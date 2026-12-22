package com.riyanlab;

import org.junit.jupiter.api.Test;
import org.springframework.mock.web.*;
import java.time.*;
import java.util.concurrent.atomic.AtomicInteger;
import static org.junit.jupiter.api.Assertions.*;

class QuietHoursTest {
    private static long ist(String time){return Instant.parse("2027-01-05T"+time+":00+05:30").toEpochMilli();}
    private static QuietHours at(String time){var q=new QuietHours(true,"staging");q.clock=()->ist(time);return q;}

    @Test void restsFromHalfPastTwoToHalfPastNineIst(){
        assertFalse(at("02:29").resting());assertTrue(at("02:30").resting());
        assertTrue(at("09:29").resting());assertFalse(at("09:30").resting());assertFalse(at("21:00").resting());
        var prod=new QuietHours(true,"production");prod.clock=()->ist("04:00");assertFalse(prod.resting());
        var off=new QuietHours(false,"staging");off.clock=()->ist("04:00");assertFalse(off.resting());
    }
    @Test void aSignedInBrowserOrTheEaKeepsJobsRunningButTheHealthPingDoesNot()throws Exception{
        var q=at("04:00");
        q.doFilter(new MockHttpServletRequest("GET","/api/v1/health"),new MockHttpServletResponse(),new MockFilterChain());
        assertTrue(q.resting());
        var app=new MockHttpServletRequest("GET","/api/v1/records/pnl");app.setCookies(new jakarta.servlet.http.Cookie("RIYAN_SESSION","x"));
        q.doFilter(app,new MockHttpServletResponse(),new MockFilterChain());assertFalse(q.resting());
        q.clock=()->ist("04:03");assertTrue(q.resting(),"rests again after two minutes without use");
        var ea=new MockHttpServletRequest("POST","/api/v1/broker/connector/poll");ea.addHeader("X-Riyan-Connector-Token","x");
        q.doFilter(ea,new MockHttpServletResponse(),new MockFilterChain());assertFalse(q.resting());
    }
    @Test void everyRepeatingJobIsSkippedWhileRestingAndResumesByItself()throws Exception{
        var q=at("04:00");var runs=new AtomicInteger();
        var scheduler=new QuietHours.Scheduler(q);scheduler.initialize();
        try{
            scheduler.scheduleWithFixedDelay(runs::incrementAndGet,Duration.ofMillis(10));
            Thread.sleep(200);assertEquals(0,runs.get());
            q.clock=()->ist("09:30");
            for(int i=0;i<100&&runs.get()<2;i++)Thread.sleep(20);
            assertTrue(runs.get()>=2);
        }finally{scheduler.shutdown();}
    }
}
