package com.riyanlab;

import com.zaxxer.hikari.HikariDataSource;
import org.flywaydb.core.Flyway;
import org.springframework.jdbc.datasource.AbstractDataSource;
import java.sql.*;
import java.time.*;
import java.util.*;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.locks.*;

/**
 * The application's DataSource when a replica is configured. All work goes to one active database. When the
 * original reports that its free plan allowance is used up (at once), or cannot be reached for 3 minutes, the
 * replica takes over; the caller that hit the error simply continues on the replica.
 *
 * Each database keeps one row in its own <schema>_sync.state. mode is ACTIVE once a database has taken writes
 * that the other side may not have, so the right one is found again after a restart:
 *   normal:          original ACTIVE, replica STANDBY (an exact copy as of the last sync)
 *   after a switch:  both ACTIVE; the one with the later activated_at is in use
 * sync() brings both back to normal.
 */
class FailoverDataSource extends AbstractDataSource implements AutoCloseable {
    static final long OUTAGE_MS=3*60_000,RETRY_MS=30_000,ID_GAP=1_000_000;
    private static final long PAUSE_WAIT_MS=20_000;
    record State(boolean active,long activatedAt,long lastSyncAt,long mergedFrom){}
    private final HikariDataSource original,replica;
    private final String schema,sync;
    private final DatabaseMirror mirror;
    // Borrowing a connection takes the read lock; moving data back to the original takes the write lock.
    private final ReentrantReadWriteLock gate=new ReentrantReadWriteLock(true);
    private final ReentrantLock switching=new ReentrantLock();
    private volatile HikariDataSource active;
    private volatile long failingSince,lastSwitchTry,lastSyncAt;
    private volatile Runnable onSwitch=()->{};
    java.util.function.LongSupplier clock=System::currentTimeMillis; // injectable for tests

    FailoverDataSource(HikariDataSource original,HikariDataSource replica,String schema){
        this.original=original;this.replica=replica;this.schema=schema;sync=DatabaseMirror.q(schema+"_sync");mirror=new DatabaseMirror(schema);active=original;
    }
    boolean onReplica(){return active==replica;}
    long lastSyncAt(){return lastSyncAt;}
    void onSwitch(Runnable action){onSwitch=action;}

    /** Chooses the database before Flyway and the rest of the application start. */
    void start(long patienceMs){
        State first=null,second=null;long until=clock.getAsLong()+patienceMs;
        while(first==null){
            try{first=state(original,true);}
            catch(SQLException e){
                if(quotaUsedUp(e)||clock.getAsLong()>=until){log("The original database is not available at start: "+reason(e));break;}
                pause(3000);
            }
        }
        try{second=state(replica,false);}catch(SQLException e){log("The replica database is not available at start: "+reason(e));}
        if(second!=null)lastSyncAt=second.lastSyncAt();
        if(first==null){
            if(second!=null)try{activate(replica);return;}catch(SQLException|RuntimeException e){log("The replica could not take over: "+reason(e));}
            return; // neither is usable: fail as before, Render restarts the service
        }
        if(second!=null&&second.active()&&second.activatedAt()>first.activatedAt())active=replica;
        log("Using the "+name(active)+" database");
    }

    @Override public Connection getConnection()throws SQLException{
        var used=active;
        try{return borrow();}
        catch(SQLTransientConnectionException e){
            if(!failover(used,e))throw e;
            return borrow();
        }
    }
    @Override public Connection getConnection(String user,String password)throws SQLException{throw new SQLFeatureNotSupportedException();}

    private Connection borrow()throws SQLException{
        boolean open=false;
        try{open=gate.readLock().tryLock(PAUSE_WAIT_MS,TimeUnit.MILLISECONDS);}catch(InterruptedException e){Thread.currentThread().interrupt();}
        if(!open)throw new SQLTransientException("The database is being synchronised, please retry");
        try{var c=active.getConnection();failingSince=0;return c;}
        finally{gate.readLock().unlock();}
    }

    /** True when another database is now in use and the caller should try again. */
    private boolean failover(HikariDataSource failed,SQLException error){
        if(active!=failed)return true;
        // Without a cause this is only a busy pool, not a database problem.
        if(error.getCause()==null&&error.getNextException()==null)return false;
        long now=clock.getAsLong();if(failingSince==0)failingSince=now;
        if(!quotaUsedUp(error)&&now-failingSince<OUTAGE_MS)return false;
        if(!switching.tryLock())return false;
        try{
            if(active!=failed)return true;
            if(now-lastSwitchTry<RETRY_MS)return false;
            lastSwitchTry=now;
            var other=failed==original?replica:original;
            log("The "+name(failed)+" database is not available: "+reason(error));
            activate(other);
            return true;
        }catch(SQLException|RuntimeException e){log("The other database could not take over: "+reason(e));return false;}
        finally{switching.unlock();}
    }

    private void activate(HikariDataSource next)throws SQLException{
        var state=state(next,next==original);
        if(next==replica&&!state.active()&&state.lastSyncAt()==0)throw new IllegalStateException("The replica has never been synchronised");
        migrate(next);
        try(var c=next.getConnection()){
            DatabaseMirror.prepare(c);
            try{
                lockState(c,state);
                if(!state.active()){
                    // Remember the replica exactly as it was at the last sync: needed to merge both sides later.
                    try(var s=c.createStatement()){s.execute("TRUNCATE "+sync+".baseline");}
                    mirror.saveBaseline(c,sync+".baseline");
                    mirror.skipIds(c,ID_GAP);
                    // The replica may not know orders placed since the last sync, so it must not open new broker
                    // orders by itself. Closing and stop changes still run. An admin turns the switch off again.
                    try(var s=c.createStatement()){s.executeUpdate("UPDATE "+DatabaseMirror.q(schema)+".broker_accounts SET kill_switch=true,updated_at=now() WHERE NOT kill_switch");}
                }
                update(c,"mode='ACTIVE',activated_at="+clock.getAsLong());
                c.commit();
            }catch(SQLException|RuntimeException e){c.rollback();throw e;}
        }
        active=next;failingSince=0;
        log("Switched to the "+name(next)+" database"+(next==replica?" (data as of "+Instant.ofEpochMilli(state.lastSyncAt())+")":""));
        onSwitch.run();
    }

    /**
     * The nightly job. Normally copies the original to the replica. When the replica has been in use and the
     * original is back, first merges the replica's changes into the original and returns to it.
     */
    synchronized String sync()throws SQLException{
        State first;
        // After an outage the pool can still report its last failure once, although the database is back.
        try{first=state(original,true);}catch(SQLException e){first=state(original,true);}
        migrate(original);
        var second=state(replica,false);migrate(replica);
        String merged="";
        if(second.active()&&first.mergedFrom()!=second.activatedAt())merged=moveBack(second)+"; ";
        else if(active==replica)throw new IllegalStateException("The replica is in use but is not marked active");
        try(var from=original.getConnection();var to=replica.getConnection()){
            from.setTransactionIsolation(Connection.TRANSACTION_REPEATABLE_READ);from.setReadOnly(true);
            DatabaseMirror.prepare(from);DatabaseMirror.prepare(to);
            try{
                single(to);lockState(to,second);
                var r=mirror.mirror(from,to);long now=clock.getAsLong();
                try(var s=to.createStatement()){s.execute("TRUNCATE "+sync+".baseline");}
                update(to,"mode='STANDBY',last_sync_at="+now);
                to.commit();lastSyncAt=now;
                return merged+"replica updated, "+r.copied()+" rows copied, "+r.deleted()+" removed";
            }finally{from.rollback();to.rollback();}
        }
    }

    private String moveBack(State replicaState)throws SQLException{
        boolean pause=active==replica,locked=false;
        if(pause){
            try{locked=gate.writeLock().tryLock(PAUSE_WAIT_MS,TimeUnit.MILLISECONDS);}catch(InterruptedException e){Thread.currentThread().interrupt();}
            if(!locked)throw new IllegalStateException("The database is busy, trying again later");
        }
        try{
            if(pause)for(int i=0;replica.getHikariPoolMXBean().getActiveConnections()>0;i++){
                if(i>=60)throw new IllegalStateException("Database work did not finish in time, trying again later");
                pause(250);
            }
            try(var from=replica.getConnection();var to=original.getConnection()){
                from.setTransactionIsolation(Connection.TRANSACTION_REPEATABLE_READ);from.setReadOnly(true);
                DatabaseMirror.prepare(from);DatabaseMirror.prepare(to);
                try{
                    single(to);
                    var r=mirror.merge(from,to,sync+".baseline");
                    update(to,"mode='ACTIVE',activated_at="+clock.getAsLong()+",merged_from="+replicaState.activatedAt());
                    to.commit();
                    active=original;failingSince=0;
                    log("Back on the original database");
                    if(pause)onSwitch.run();
                    return "merged "+r.copied()+" rows from the replica, "+r.deleted()+" removed";
                }finally{from.rollback();to.rollback();}
            }
        }finally{if(locked)gate.writeLock().unlock();}
    }

    // During a deploy two instances overlap for a moment: only one may write a copy.
    private static void single(Connection c)throws SQLException{
        try(var s=c.createStatement();var rs=s.executeQuery("SELECT pg_try_advisory_xact_lock(7310226,1)")){
            rs.next();if(!rs.getBoolean(1))throw new IllegalStateException("Another instance is synchronising");
        }
    }

    // A switch and a copy both change the replica: whichever comes second must see that and give up.
    private void lockState(Connection c,State expected)throws SQLException{
        try(var s=c.createStatement();var rs=s.executeQuery("SELECT activated_at,last_sync_at FROM "+sync+".state FOR UPDATE")){
            rs.next();if(rs.getLong(1)!=expected.activatedAt()||rs.getLong(2)!=expected.lastSyncAt())throw new IllegalStateException("The database state changed meanwhile, trying again later");
        }
    }

    private State state(HikariDataSource db,boolean activeByDefault)throws SQLException{
        try(var c=db.getConnection();var s=c.createStatement()){
            s.execute("CREATE SCHEMA IF NOT EXISTS "+sync);
            s.execute("CREATE TABLE IF NOT EXISTS "+sync+".state(id int PRIMARY KEY CHECK(id=1),mode text NOT NULL,activated_at bigint NOT NULL DEFAULT 0,last_sync_at bigint NOT NULL DEFAULT 0,merged_from bigint NOT NULL DEFAULT 0)");
            s.execute("CREATE TABLE IF NOT EXISTS "+sync+".baseline(table_name text,row_key text,digest text NOT NULL,PRIMARY KEY(table_name,row_key))");
            s.execute("INSERT INTO "+sync+".state(id,mode) VALUES(1,'"+(activeByDefault?"ACTIVE":"STANDBY")+"') ON CONFLICT DO NOTHING");
            try(var rs=s.executeQuery("SELECT mode='ACTIVE',activated_at,last_sync_at,merged_from FROM "+sync+".state")){
                rs.next();return new State(rs.getBoolean(1),rs.getLong(2),rs.getLong(3),rs.getLong(4));
            }
        }
    }
    private void update(Connection c,String set)throws SQLException{try(var s=c.createStatement()){s.executeUpdate("UPDATE "+sync+".state SET "+set+" WHERE id=1");}}
    private void migrate(HikariDataSource db){Flyway.configure().dataSource(db).defaultSchema(schema).schemas(schema).createSchemas(true).load().migrate();}

    /** Neon answers a new connection with SQLSTATE 53000 once the monthly compute hours or transfer are used up. */
    static boolean quotaUsedUp(Throwable error){
        for(var e:chain(error)){
            if(e instanceof SQLException s&&"53000".equals(s.getSQLState()))return true;
            String m=Objects.toString(e.getMessage(),"").toLowerCase(Locale.ROOT);
            if(m.contains("exceeded")&&m.contains("quota"))return true;
        }
        return false;
    }
    private static List<Throwable> chain(Throwable error){
        var seen=new LinkedHashSet<Throwable>();var next=new ArrayDeque<Throwable>(List.of(error));
        while(!next.isEmpty()&&seen.size()<20){
            var e=next.poll();if(!seen.add(e))continue;
            if(e.getCause()!=null)next.add(e.getCause());
            if(e instanceof SQLException s&&s.getNextException()!=null)next.add(s.getNextException());
        }
        return List.copyOf(seen);
    }
    static String reason(Throwable e){var c=chain(e);return Objects.toString(c.getLast().getMessage(),c.getLast().getClass().getSimpleName()).replaceAll("\\s+"," ");}
    private String name(HikariDataSource db){return db==original?"original":"replica";}
    private static void pause(long ms){try{Thread.sleep(ms);}catch(InterruptedException e){Thread.currentThread().interrupt();throw new IllegalStateException("Interrupted");}}
    private static void log(String text){System.out.println(Instant.now()+" Database backup: "+text);}
    @Override public void close(){original.close();replica.close();}
}
