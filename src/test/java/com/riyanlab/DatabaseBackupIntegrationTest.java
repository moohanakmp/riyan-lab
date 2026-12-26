package com.riyanlab;

import com.zaxxer.hikari.HikariDataSource;
import org.junit.jupiter.api.*;
import org.junit.jupiter.api.condition.EnabledIfEnvironmentVariable;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.jdbc.datasource.DriverManagerDataSource;
import java.sql.SQLException;
import java.time.Instant;
import java.util.*;
import java.util.concurrent.atomic.AtomicLong;
import static org.junit.jupiter.api.Assertions.*;

/** Runs against two real databases, created next to the one in DATABASE_URL. */
@EnabledIfEnvironmentVariable(named="RIYAN_INTEGRATION_TEST",matches="true")
class DatabaseBackupIntegrationTest {
    static final String URL=System.getenv().getOrDefault("DATABASE_URL",""),USER=System.getenv("DB_USER"),PASSWORD=System.getenv("DB_PASSWORD"),SCHEMA="backup_test";
    static final String ORIGINAL="riyan_backup_original",REPLICA="riyan_backup_replica";
    static JdbcTemplate server(){return new JdbcTemplate(new DriverManagerDataSource(URL,USER,PASSWORD));}
    static String url(String db){return URL.replaceFirst("/[^/?]+(\\?.*)?$","/"+db+"$1");}
    static void available(String db,boolean yes){
        server().execute("ALTER DATABASE "+db+" ALLOW_CONNECTIONS "+yes);
        if(!yes)server().queryForList("SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname=?",db);
    }
    static void recreate(){for(var db:List.of(ORIGINAL,REPLICA)){server().execute("DROP DATABASE IF EXISTS "+db+" WITH (FORCE)");server().execute("CREATE DATABASE "+db);}}
    static HikariDataSource pool(String db){
        var p=new HikariDataSource();p.setJdbcUrl(url(db));p.setUsername(USER);p.setPassword(PASSWORD);p.setSchema(SCHEMA);
        p.setMaximumPoolSize(4);p.setMinimumIdle(0);p.setConnectionTimeout(1000);p.setValidationTimeout(500);p.setInitializationFailTimeout(-1);return p;
    }
    static JdbcTemplate direct(String db){var d=new DriverManagerDataSource(url(db),USER,PASSWORD);d.setSchema(SCHEMA);return new JdbcTemplate(d);}

    final AtomicLong now=new AtomicLong(System.currentTimeMillis());
    final List<FailoverDataSource> opened=new ArrayList<>();
    FailoverDataSource open(){var d=new FailoverDataSource(pool(ORIGINAL),pool(REPLICA),SCHEMA);d.clock=now::get;opened.add(d);d.start(0);return d;}
    FailoverDataSource db;JdbcTemplate app,original,replica;
    @BeforeEach void fresh(){
        recreate();db=open();app=new JdbcTemplate(db);original=direct(ORIGINAL);replica=direct(REPLICA);
        org.flywaydb.core.Flyway.configure().dataSource(db).defaultSchema(SCHEMA).schemas(SCHEMA).load().migrate();
        app.update("INSERT INTO auth_users(username,password_hash,role) VALUES('kalai','x','admin')");
    }
    @AfterEach void close(){opened.forEach(FailoverDataSource::close);for(var d:List.of(ORIGINAL,REPLICA))server().execute("DROP DATABASE IF EXISTS "+d+" WITH (FORCE)");}

    static void signal(JdbcTemplate j,String id,String status,long minute){
        j.update("INSERT INTO auto_signals(source_id,status,payload,created_by,entry_price,event_time,updated_at) VALUES(?,?,?::jsonb,'kalai',2650.10,'2026-12-26T01:02:03.123456Z',to_timestamp(?)) "
            +"ON CONFLICT(source_id) DO UPDATE SET status=EXCLUDED.status,updated_at=EXCLUDED.updated_at",id,status,"{\"a\":[1.50,null,\"é\"],\"n\":null}",1_700_000_000L+minute*60);
    }
    static String status(JdbcTemplate j,String id){var r=j.queryForList("SELECT status FROM auto_signals WHERE source_id=?",String.class,id);return r.isEmpty()?null:r.getFirst();}
    void assertSame(){
        for(var t:original.queryForList("SELECT tablename FROM pg_tables WHERE schemaname=?",String.class,SCHEMA)){
            if(t.equals("flyway_schema_history"))continue;
            String sql="SELECT coalesce(string_agg(t::text,'|' ORDER BY t::text),'') FROM "+t+" t";
            assertEquals(original.queryForObject(sql,String.class),replica.queryForObject(sql,String.class),t);
        }
    }
    /** Pooled connections that were just cut fail first, one per call; then opening a new one fails. */
    void outage(){
        for(int i=0;i<10;i++)
            if(assertThrows(RuntimeException.class,()->app.queryForObject("SELECT 1",Integer.class),"a short interruption does not switch") instanceof org.springframework.jdbc.CannotGetJdbcConnectionException)return;
        fail("The database still accepts connections");
    }
    /** The original stops answering and stays away long enough for the replica to take over. */
    void failOver(){
        available(ORIGINAL,false);
        outage();
        assertFalse(db.onReplica());
        now.addAndGet(FailoverDataSource.OUTAGE_MS+1000);
        assertEquals(1,app.queryForObject("SELECT 1",Integer.class),"the caller continues on the replica");
        assertTrue(db.onReplica());
    }

    @Test void nightlyCopyIsExactAndOnlySendsChanges()throws Exception{
        for(int i=0;i<1200;i++)signal(app,"s"+i,"OPEN",i);
        app.update("INSERT INTO order_flow_minutes(symbol,t,o,h,l,c,buy,sell,trades,partial,cells) VALUES('XAUUSD',60000,0.1,1e-7,2650.123456789,3,4,5,6,false,'[[1.1,2]]'::jsonb)");
        app.update("INSERT INTO auth_sessions(token_hash,user_id,csrf_hash,expires_at) VALUES(repeat('a',64),(SELECT id FROM auth_users),repeat('b',64),now())");
        assertTrue(db.sync().contains("1203 rows copied, 0 removed"));assertSame();
        signal(app,"s5","WIN",9999);app.update("DELETE FROM auto_signals WHERE source_id='s6'");app.update("DELETE FROM auth_sessions");
        assertTrue(db.sync().contains("1 rows copied, 2 removed"));assertSame();
        assertTrue(db.sync().contains(" 0 rows copied, 0 removed"));
    }

    @Test void switchesToReplicaThenBringsEverythingBack()throws Exception{
        signal(app,"both","OPEN",1);signal(app,"replica-closes","OPEN",1);signal(app,"original-closed","OPEN",1);signal(app,"replica-deletes","OPEN",1);
        app.update("INSERT INTO broker_accounts(owner_username,account_login,account_server) VALUES('kalai','1','OctaFX-Demo')");
        db.sync();
        // Saved on the original after the nightly copy: the replica does not have these.
        signal(app,"original-only","WIN",5);signal(app,"original-closed","WIN",5);signal(app,"both","TP1",5);
        app.update("INSERT INTO news_feed_items(symbol,headline,source_url) VALUES('XAUUSD','same link','https://n/1')");
        failOver();
        assertNull(status(app,"original-only"));assertEquals("OPEN",status(app,"original-closed"));
        assertEquals(true,app.queryForObject("SELECT kill_switch FROM broker_accounts",Boolean.class),"no new broker orders from a copy that may be a day old");
        signal(app,"replica-only","OPEN",10);signal(app,"replica-closes","LOSS",10);signal(app,"both","WIN",10);
        app.update("DELETE FROM auto_signals WHERE source_id='replica-deletes'");
        app.update("INSERT INTO news_feed_items(symbol,headline,source_url) VALUES('XAUUSD','same link','https://n/1')");
        assertThrows(Exception.class,db::sync,"the original is still away");assertTrue(db.onReplica());

        available(ORIGINAL,true);
        // A restart must find the database that has the newest data.
        now.addAndGet(1000);var restarted=open();assertTrue(restarted.onReplica());
        now.addAndGet(1000);db.sync();
        assertFalse(db.onReplica());assertSame();
        assertEquals("WIN",status(app,"original-only"));assertEquals("WIN",status(app,"original-closed"));
        assertEquals("OPEN",status(app,"replica-only"));assertEquals("LOSS",status(app,"replica-closes"));assertEquals("WIN",status(app,"both"));
        assertNull(status(app,"replica-deletes"));
        assertEquals(1,app.queryForObject("SELECT count(*) FROM news_feed_items",Integer.class));
        signal(app,"after","OPEN",20);assertSameIdsUnique();
        assertTrue(db.sync().startsWith("replica updated, 1 rows"));assertSame();
        assertFalse(open().onReplica());
    }
    void assertSameIdsUnique(){assertEquals(app.queryForObject("SELECT count(*) FROM auto_signals",Integer.class),app.queryForObject("SELECT count(DISTINCT id) FROM auto_signals",Integer.class));}

    @Test void startsOnReplicaWhenOriginalIsLocked()throws Exception{
        signal(app,"x","OPEN",1);db.sync();available(ORIGINAL,false);
        var restarted=open();
        assertTrue(restarted.onReplica());assertEquals("OPEN",status(new JdbcTemplate(restarted),"x"));
    }
    @Test void neverSwitchesToAnEmptyReplica(){
        available(ORIGINAL,false);
        outage();
        now.addAndGet(FailoverDataSource.OUTAGE_MS+1000);
        assertThrows(RuntimeException.class,()->app.queryForObject("SELECT 1",Integer.class));assertFalse(db.onReplica());
    }
    @Test void anEmptyOriginalDoesNotEraseTheReplica()throws Exception{
        signal(app,"x","OPEN",1);db.sync();app.update("DELETE FROM auto_signals");app.update("DELETE FROM auth_users");
        assertThrows(IllegalStateException.class,db::sync);assertEquals("OPEN",status(replica,"x"));
    }
    @Test void returningWaitsForRunningWorkInsteadOfLosingIt()throws Exception{
        db.sync();failOver();available(ORIGINAL,true);
        try(var busy=db.getConnection()){
            busy.setAutoCommit(false);
            var sync=java.util.concurrent.CompletableFuture.supplyAsync(()->{try{return db.sync();}catch(Exception e){throw new RuntimeException(e);}});
            Thread.sleep(1500);
            try(var s=busy.createStatement()){s.executeUpdate("INSERT INTO auto_signals(source_id,payload) VALUES('late','{}')");}
            busy.commit();busy.close();
            assertTrue(sync.get().startsWith("merged "));
        }
        assertFalse(db.onReplica());assertEquals(1,app.queryForObject("SELECT count(*) FROM auto_signals WHERE source_id='late'",Integer.class));
    }
}

class DatabaseBackupTest {
    @Test void recognisesNeonQuotaErrors(){
        assertTrue(FailoverDataSource.quotaUsedUp(new java.sql.SQLTransientConnectionException("timed out",new SQLException("ERROR: Your account or project has exceeded the quota. Upgrade your plan to increase limits."))));
        assertTrue(FailoverDataSource.quotaUsedUp(new SQLException("x",new SQLException("compute time","53000"))));
        assertFalse(FailoverDataSource.quotaUsedUp(new java.sql.SQLTransientConnectionException("timed out",new SQLException("Connection refused","08001"))));
    }
    @Test void copyIsDueOnceADayAtTenPastTwo(){
        long before=Instant.parse("2026-12-26T20:39:00Z").toEpochMilli(),after=Instant.parse("2026-12-26T20:41:00Z").toEpochMilli(); // 02:09 and 02:11 IST
        assertEquals(Instant.parse("2026-12-25T20:40:00Z").toEpochMilli(),DatabaseBackup.NightlySync.lastDue(before));
        assertEquals(Instant.parse("2026-12-26T20:40:00Z").toEpochMilli(),DatabaseBackup.NightlySync.lastDue(after));
        assertTrue(DatabaseBackup.SYNC_AT.isBefore(java.time.LocalTime.of(2,30)),"before the quiet hours, when scheduled jobs rest");
    }
}
