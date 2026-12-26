package com.riyanlab;

import jakarta.servlet.FilterChain;
import jakarta.servlet.ServletException;
import jakarta.servlet.http.*;
import org.springframework.beans.factory.annotation.Value;
import org.springframework.boot.task.ThreadPoolTaskSchedulerBuilder;
import org.springframework.context.annotation.Bean;
import org.springframework.context.annotation.Configuration;
import org.springframework.scheduling.Trigger;
import org.springframework.scheduling.concurrent.ThreadPoolTaskScheduler;
import org.springframework.stereotype.Component;
import org.springframework.web.filter.OncePerRequestFilter;
import java.io.IOException;
import java.time.*;
import java.util.concurrent.ScheduledFuture;

/**
 * Night rest for the free Neon database. Free Neon gives 100 compute hours a month and stops the
 * database until the next month when they are used up. The database is billed while anything
 * queries it (it sleeps after 5 idle minutes), and the scheduled jobs query it every few seconds.
 * From 02:30 to 09:30 IST the staging service therefore skips every @Scheduled job and the order
 * flow saves: no scans and no alerts. Approved by the owner on 2026-12-22.
 * The web service itself stays awake (KeepAwake pings /health, which does not use the database),
 * so the jobs start again at 09:30 without anybody opening the app. When a signed-in browser or
 * the MT5 EA is in use, the database is awake anyway, so the jobs run as normal.
 */
@Component
public class QuietHours extends OncePerRequestFilter {
    static final String TEXT="02:30 to 09:30 IST";
    static final long IN_USE_MS=2*60_000;
    private static final LocalTime FROM=LocalTime.of(2,30),TO=LocalTime.of(9,30);
    // Staging only, like KeepAwake: production sleeps by itself.
    private final boolean enabled;
    private volatile long lastUse;
    java.util.function.LongSupplier clock=System::currentTimeMillis; // injectable for tests
    public QuietHours(@Value("${app.quiet-hours.enabled:true}") boolean enabled,@Value("${APP_ENV:production}") String env){
        this.enabled=enabled&&"staging".equalsIgnoreCase(env);
    }
    static boolean inWindow(Instant now){var t=now.atZone(ZoneId.of("Asia/Kolkata")).toLocalTime();return !t.isBefore(FROM)&&t.isBefore(TO);}
    /** True while background work must leave the database alone. */
    public boolean resting(){
        long now=clock.getAsLong();
        return enabled&&inWindow(Instant.ofEpochMilli(now))&&now-lastUse>IN_USE_MS;
    }
    @Override protected void doFilterInternal(HttpServletRequest req,HttpServletResponse res,FilterChain chain)throws ServletException,IOException{
        if(req.getRequestURI().startsWith("/api/")&&(req.getHeader("X-Riyan-Connector-Token")!=null||signedIn(req)))lastUse=clock.getAsLong();
        chain.doFilter(req,res);
    }
    private static boolean signedIn(HttpServletRequest req){
        if(req.getCookies()!=null)for(var c:req.getCookies())if("RIYAN_SESSION".equals(c.getName())&&!c.getValue().isBlank())return true;
        return false;
    }

    /** Runs every @Scheduled job, so a job added later rests too. Direct calls are not affected.
     *  (A Spring TaskDecorator cannot do this: skipping a run there also cancels all later runs.) */
    static class Scheduler extends ThreadPoolTaskScheduler {
        private final QuietHours quiet;
        Scheduler(QuietHours quiet){this.quiet=quiet;}
        private Runnable unlessResting(Runnable job){return ()->{if(!quiet.resting())job.run();};}
        @Override public ScheduledFuture<?> schedule(Runnable job,Trigger trigger){return super.schedule(unlessResting(job),trigger);}
        @Override public ScheduledFuture<?> scheduleAtFixedRate(Runnable job,Instant start,Duration period){return super.scheduleAtFixedRate(unlessResting(job),start,period);}
        @Override public ScheduledFuture<?> scheduleAtFixedRate(Runnable job,Duration period){return super.scheduleAtFixedRate(unlessResting(job),period);}
        @Override public ScheduledFuture<?> scheduleWithFixedDelay(Runnable job,Instant start,Duration delay){return super.scheduleWithFixedDelay(unlessResting(job),start,delay);}
        @Override public ScheduledFuture<?> scheduleWithFixedDelay(Runnable job,Duration delay){return super.scheduleWithFixedDelay(unlessResting(job),delay);}
    }
    @Configuration
    static class Scheduling {
        // Replaces Spring Boot's own scheduler and keeps its settings (spring.task.scheduling.*).
        @Bean ThreadPoolTaskScheduler taskScheduler(ThreadPoolTaskSchedulerBuilder builder,QuietHours quiet){return builder.configure(new Scheduler(quiet));}
    }
}
