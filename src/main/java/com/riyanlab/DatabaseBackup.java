package com.riyanlab;

import com.zaxxer.hikari.HikariDataSource;
import org.springframework.boot.autoconfigure.condition.ConditionalOnExpression;
import org.springframework.boot.context.properties.bind.*;
import org.springframework.boot.jdbc.DataSourceBuilder;
import org.springframework.context.annotation.*;
import org.springframework.core.env.Environment;
import org.springframework.scheduling.annotation.Scheduled;
import java.time.*;

/**
 * Original and replica database (owner's request, 2026-12-26). Active only when BACKUP_DATABASE_URL is set;
 * without it Spring Boot's normal single DataSource is used and nothing here runs.
 * The copy runs once a day at 02:10 IST, just before QuietHours starts at 02:30, while the database is awake
 * anyway. If the service was asleep then, it runs when the service is next awake outside the quiet hours.
 */
@Configuration
@ConditionalOnExpression("!'${app.backup.url:}'.isBlank()")
class DatabaseBackup {
    static final LocalTime SYNC_AT=LocalTime.of(2,10);
    static final long RETRY_MS=60*60_000;

    @Bean(destroyMethod="close") FailoverDataSource dataSource(Environment env){
        var db=new FailoverDataSource(
            pool(env,"original","spring.datasource.url","spring.datasource.username","spring.datasource.password"),
            pool(env,"replica","app.backup.url","app.backup.username","app.backup.password"),
            env.getRequiredProperty("spring.flyway.default-schema"));
        db.start(60_000);
        return db;
    }
    private static HikariDataSource pool(Environment env,String name,String url,String user,String password){
        var pool=DataSourceBuilder.create().type(HikariDataSource.class).url(env.getRequiredProperty(url)).username(env.getProperty(user)).password(env.getProperty(password)).build();
        Binder.get(env).bind("spring.datasource.hikari",Bindable.ofInstance(pool));
        pool.setPoolName(name);pool.setInitializationFailTimeout(-1); // an unavailable database must not stop the start
        return pool;
    }
    @Bean NightlySync nightlySync(FailoverDataSource db,BackgroundScanner scanner){return new NightlySync(db,scanner);}

    static class NightlySync {
        private final FailoverDataSource db;private long nextTry;
        java.util.function.LongSupplier clock=System::currentTimeMillis; // injectable for tests
        NightlySync(FailoverDataSource db,BackgroundScanner scanner){this.db=db;db.onSwitch(scanner::forgetLedger);}
        /** The most recent 02:10 IST. */
        static long lastDue(long now){
            var t=Instant.ofEpochMilli(now).atZone(ZoneId.of("Asia/Kolkata"));var due=t.with(SYNC_AT);
            return (due.isAfter(t)?due.minusDays(1):due).toInstant().toEpochMilli();
        }
        @Scheduled(initialDelay=120_000,fixedDelay=300_000) public void tick(){
            long now=clock.getAsLong();
            if(db.lastSyncAt()>=lastDue(now)||now<nextTry)return;
            nextTry=now+RETRY_MS;
            try{System.out.println(Instant.now()+" Database backup: sync done, "+db.sync());}
            catch(Exception e){System.err.println(Instant.now()+" Database backup: sync failed, next try in an hour: "+FailoverDataSource.reason(e));}
        }
    }
}
