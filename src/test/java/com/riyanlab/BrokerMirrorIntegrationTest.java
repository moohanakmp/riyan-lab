package com.riyanlab;

import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import com.fasterxml.jackson.databind.node.ObjectNode;
import jakarta.servlet.http.Cookie;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.condition.EnabledIfEnvironmentVariable;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.boot.test.autoconfigure.web.servlet.AutoConfigureMockMvc;
import org.springframework.boot.test.context.SpringBootTest;
import org.springframework.http.MediaType;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.test.web.servlet.MockMvc;
import java.util.Map;
import static org.junit.jupiter.api.Assertions.*;
import static org.springframework.test.web.servlet.request.MockMvcRequestBuilders.*;
import static org.springframework.test.web.servlet.result.MockMvcResultMatchers.*;

@SpringBootTest
@AutoConfigureMockMvc
@EnabledIfEnvironmentVariable(named="RIYAN_INTEGRATION_TEST",matches="true")
class BrokerMirrorIntegrationTest {
    @Autowired private MockMvc mvc;
    @Autowired private ObjectMapper mapper;
    @Autowired private JdbcTemplate jdbc;
    @Autowired private BrokerMirrorService broker;
    private static final String ENGINE="broker-it-engine";

    private record Session(Cookie[] cookies,String csrf){}

    private Session login(String user,String password) throws Exception {
        var r=mvc.perform(post("/api/v1/auth/login").contentType(MediaType.APPLICATION_JSON)
            .content(mapper.writeValueAsString(Map.of("username",user,"password",password)))).andExpect(status().isOk()).andReturn();
        return new Session(r.getResponse().getCookies(),mapper.readTree(r.getResponse().getContentAsString()).path("csrf").asText());
    }
    private void ensureUser(Session admin,String user,String role,String password) throws Exception {
        if(jdbc.queryForObject("SELECT count(*) FROM auth_users WHERE username=?",Integer.class,user)>0)return;
        mvc.perform(post("/api/v1/auth/users").cookie(admin.cookies).header("X-CSRF-Token",admin.csrf).header("X-Paper-Engine",ENGINE)
            .contentType(MediaType.APPLICATION_JSON).content(mapper.writeValueAsString(Map.of("username",user,"role",role,"password",password))))
            .andExpect(status().isOk());
    }
    private ObjectNode signal(String key) {
        var n=mapper.createObjectNode();
        n.put("sym","XAUUSD").put("dir","BUY").put("entry",100).put("sl",99.5).put("tp",102).put("tp1",100.5).put("tp2",101).put("tp3",102)
            .put("units",1).put("lot",.01).put("status","OPEN").put("paperOnly",true).put("accountingVersion",2)
            .put("signalKey",key).put("updatedAt",System.currentTimeMillis()).putNull("brokerOrderId");
        return n;
    }
    private void putSignal(Session s,String id,JsonNode body) throws Exception {
        mvc.perform(put("/api/v1/records/auto-signals/"+id).cookie(s.cookies).header("X-CSRF-Token",s.csrf).header("X-Paper-Engine",ENGINE)
            .contentType(MediaType.APPLICATION_JSON).content(mapper.writeValueAsString(body))).andExpect(status().isOk());
    }
    private String poll(String token,Map<String,String> form) throws Exception {
        var req=post("/api/v1/broker/connector/poll").header("X-Riyan-Connector-Token",token).contentType(MediaType.APPLICATION_FORM_URLENCODED);
        for(var e:form.entrySet())req=req.param(e.getKey(),e.getValue());
        return mvc.perform(req).andExpect(status().isOk()).andReturn().getResponse().getContentAsString();
    }
    private void report(String token,Map<String,String> form) throws Exception {
        var req=post("/api/v1/broker/connector/report").header("X-Riyan-Connector-Token",token).contentType(MediaType.APPLICATION_FORM_URLENCODED);
        for(var e:form.entrySet())req=req.param(e.getKey(),e.getValue());
        mvc.perform(req).andExpect(status().isOk());
    }
    private Map<String,Object> order(String sourceId) {
        return jdbc.queryForMap("SELECT * FROM broker_orders WHERE signal_source_id=? AND action='OPEN'",sourceId);
    }

    @Test
    void adminLinksDemoAccountAndEveryEntryIsMirroredWithBrokerEvidence() throws Exception {
        Session root=login("testadmin","unit-test-password-1234");
        ensureUser(root,"brokeradmin","admin","broker-admin-password-123");
        ensureUser(root,"brokeruser","user","broker-user-password-123");
        Session admin=login("brokeradmin","broker-admin-password-123");
        Session user=login("brokeruser","broker-user-password-123");

        // Admin-only, and the connector rejects missing/unknown tokens.
        mvc.perform(get("/api/v1/broker/account")).andExpect(status().isUnauthorized());
        mvc.perform(get("/api/v1/broker/account").cookie(user.cookies)).andExpect(status().isForbidden());
        mvc.perform(post("/api/v1/broker/connector/poll").contentType(MediaType.APPLICATION_FORM_URLENCODED).param("login","1"))
            .andExpect(status().isUnauthorized());
        mvc.perform(post("/api/v1/broker/connector/poll").header("X-Riyan-Connector-Token","rlc_not-a-real-token-at-all")
            .contentType(MediaType.APPLICATION_FORM_URLENCODED)).andExpect(status().isUnauthorized());

        // EXECUTE is refused before a token exists; CSRF is required.
        mvc.perform(put("/api/v1/broker/account").cookie(admin.cookies).contentType(MediaType.APPLICATION_JSON).content("{}"))
            .andExpect(status().isForbidden());
        mvc.perform(put("/api/v1/broker/account").cookie(admin.cookies).header("X-CSRF-Token",admin.csrf).contentType(MediaType.APPLICATION_JSON)
            .content("{\"accountLogin\":\"99887766\",\"accountServer\":\"OctaFX-Demo\",\"mode\":\"EXECUTE\",\"enabled\":true}"))
            .andExpect(status().isBadRequest()).andExpect(jsonPath("$.reason").exists());

        String token=mapper.readTree(mvc.perform(post("/api/v1/broker/account/token").cookie(admin.cookies).header("X-CSRF-Token",admin.csrf))
            .andExpect(status().isOk()).andReturn().getResponse().getContentAsString()).path("token").asText();
        assertTrue(token.startsWith("rlc_"));
        assertEquals(0,jdbc.queryForObject("SELECT count(*) FROM broker_accounts WHERE connector_token_hash=?",Integer.class,token));

        // 1) Dry-run (default): entry is recorded, never dispatched.
        mvc.perform(put("/api/v1/broker/account").cookie(admin.cookies).header("X-CSRF-Token",admin.csrf).contentType(MediaType.APPLICATION_JSON)
            .content("{\"accountLogin\":\"99887766\",\"accountServer\":\"OctaFX-Demo\",\"enabled\":true}"))
            .andExpect(status().isOk()).andExpect(jsonPath("$.account.mode").value("DRY_RUN"));
        mvc.perform(post("/api/v1/paper/lease").cookie(admin.cookies).header("X-CSRF-Token",admin.csrf).header("X-Paper-Engine",ENGINE))
            .andExpect(status().isOk());
        putSignal(admin,"broker-it-dry",signal("broker-it-dry"));
        assertEquals("DRY_RUN",order("broker-it-dry").get("state"));
        var demo=Map.of("login","99887766","server","OctaFX-Demo","mode","demo","balance","1000","equity","1000","currency","USD");
        String idle=poll(token,demo);
        assertTrue(idle.startsWith("IDLE|"),idle);
        assertFalse(idle.contains("CMD|"));
        // Link test carries every mapped symbol so the EA checks all three in one tap (also works in dry-run).
        String ping=mapper.readTree(mvc.perform(post("/api/v1/broker/ping").cookie(admin.cookies).header("X-CSRF-Token",admin.csrf))
            .andExpect(status().isOk()).andReturn().getResponse().getContentAsString()).path("clientOrderId").asText();
        String pingCmd=poll(token,demo);
        assertTrue(pingCmd.contains("|"+ping+"|PING|XAUUSD,XAGUSD,BTCUSD|"),pingCmd);
        report(token,Map.of("clientId",ping,"status","DONE","message","ALL SYMBOLS OK XAUUSD=OK bid=1 XAGUSD=OK bid=1 BTCUSD=OK bid=1"));
        assertEquals("DONE",jdbc.queryForObject("SELECT state FROM broker_orders WHERE client_order_id=?",String.class,ping));

        // 2) Execute on demo: queued, dispatched only to the matching terminal.
        mvc.perform(put("/api/v1/broker/account").cookie(admin.cookies).header("X-CSRF-Token",admin.csrf).contentType(MediaType.APPLICATION_JSON)
            .content("{\"mode\":\"EXECUTE\"}")).andExpect(status().isOk());
        putSignal(admin,"broker-it-live",signal("broker-it-live"));
        var o=order("broker-it-live");
        assertEquals("QUEUED",o.get("state"));
        assertEquals(0,new java.math.BigDecimal("0.01").compareTo((java.math.BigDecimal)o.get("volume")));
        String wrong=poll(token,Map.of("login","11111111","server","OctaFX-Demo","mode","demo"));
        assertTrue(wrong.startsWith("HALT|"),wrong);
        String real=poll(token,Map.of("login","99887766","server","OctaFX-Demo","mode","real"));
        assertTrue(real.startsWith("HALT|Real-money"),real);
        assertEquals("QUEUED",order("broker-it-live").get("state"));
        String cmd=poll(token,demo);
        String clientId=(String)o.get("client_order_id");
        assertTrue(cmd.contains("|"+clientId+"|OPEN|XAUUSD|BUY|0.01|99.5|102|100|"),cmd);
        assertTrue(cmd.contains("|END"),cmd);
        assertEquals("DISPATCHED",order("broker-it-live").get("state"));
        assertFalse(poll(token,demo).contains(clientId),"never re-sent");

        report(token,Map.of("clientId",clientId,"status","FILLED","ticket","5550001","price","100.02","volume","0.01","retcode","10009","message","done"));
        o=order("broker-it-live");
        assertEquals("FILLED",o.get("state"));
        assertEquals("5550001",o.get("broker_ticket"));

        // 3) App closes the signal -> CLOSE queued for the broker position; broker close reconciled with profit.
        var closed=signal("broker-it-live");closed.put("status","CLOSED").put("pnl",1.15).put("exit",101.5).put("closedAt",System.currentTimeMillis())
            .put("updatedAt",System.currentTimeMillis()+1000);
        putSignal(admin,"broker-it-live",closed);
        String closeCmd=poll(token,Map.of("login","99887766","server","OctaFX-Demo","mode","demo","positions","5550001|"+clientId+"|XAUUSD|BUY|0.01|100.02|99.5|102|1.40"));
        assertTrue(closeCmd.contains("|CLOSE|")&&closeCmd.contains("|5550001|END"),closeCmd);
        String closeId=jdbc.queryForObject("SELECT client_order_id FROM broker_orders WHERE parent_id=? AND action='CLOSE'",String.class,o.get("id"));
        report(token,Map.of("clientId",closeId,"status","DONE","ticket","5550001","price","101.48","retcode","10009"));
        poll(token,Map.of("login","99887766","server","OctaFX-Demo","mode","demo","closes","5550001|[tp 102]|101.48|1.46|"+System.currentTimeMillis()/1000));
        o=order("broker-it-live");
        assertEquals("CLOSED",o.get("state"));
        assertEquals(0,new java.math.BigDecimal("1.46").compareTo((java.math.BigDecimal)o.get("profit_usd")));

        // 3b) Safety rules (2026-11-25 review).
        // Low Profit and Basket are paper-only and must never reach the broker, even in EXECUTE mode.
        broker.afterSignalSaved("brokeradmin","low-profit","broker-it-lp",null,signal("broker-it-lp").toString());
        broker.afterSignalSaved("brokeradmin","basket-sessions","broker-it-basket",null,signal("broker-it-basket").toString());
        assertEquals(0,jdbc.queryForObject("SELECT count(*) FROM broker_orders WHERE signal_source_id IN ('broker-it-lp','broker-it-basket')",Integer.class));
        // Signal age is measured from the signal's own time, not from when it was queued.
        broker.afterSignalSaved("brokeradmin","auto-signals","broker-it-stale",null,signal("broker-it-stale").put("ts",System.currentTimeMillis()-3_600_000L).toString());
        assertEquals("BLOCKED",order("broker-it-stale").get("state"));
        assertTrue(((String)order("broker-it-stale").get("state_reason")).contains("old"));
        // App closes a signal while the broker fill is still unconfirmed: the CLOSE waits for the fill instead of being dropped.
        var late=signal("broker-it-late");
        broker.afterSignalSaved("brokeradmin","auto-signals","broker-it-late",null,late.toString());
        String lateId=(String)order("broker-it-late").get("client_order_id");
        assertTrue(poll(token,demo).contains("|"+lateId+"|OPEN|"));
        var lateClosed=late.deepCopy().put("status","CLOSED");
        broker.afterSignalSaved("brokeradmin","auto-signals","broker-it-late",late.toString(),lateClosed.toString());
        assertFalse(poll(token,demo).contains("|CLOSE|"),"no CLOSE without a broker ticket");
        assertEquals("QUEUED",jdbc.queryForObject("SELECT state FROM broker_orders WHERE parent_id=? AND action='CLOSE'",String.class,order("broker-it-late").get("id")));
        report(token,Map.of("clientId",lateId,"status","FILLED","ticket","5550002","price","100.01","volume","0.01"));
        assertTrue(poll(token,demo).contains("|CLOSE|"),"CLOSE sent once the fill is confirmed");
        // A pending report with price 0 is never stored as a fill price.
        assertNotEquals(0,java.math.BigDecimal.ZERO.compareTo((java.math.BigDecimal)order("broker-it-late").get("fill_price")));
        // A dispatched OPEN with no position or close for 10 minutes releases its slot instead of blocking all entries.
        broker.afterSignalSaved("brokeradmin","auto-signals","broker-it-lost",null,signal("broker-it-lost").toString());
        poll(token,demo);
        jdbc.update("UPDATE broker_orders SET dispatched_at=now()-interval '11 minutes' WHERE signal_source_id='broker-it-lost' AND action='OPEN'");
        poll(token,demo);
        assertEquals("CANCELLED",order("broker-it-lost").get("state"));
        // A terminal that is not the linked account cannot change order state.
        poll(token,Map.of("login","11111111","server","OctaFX-Demo","mode","demo","closes","5550002|"+lateId+"|90|-99|"+System.currentTimeMillis()/1000));
        assertEquals("FILLED",order("broker-it-late").get("state"));

        // 3c) Open positions stay managed (2026-12-22 full test). Stop new entries: mirroring off and dry-run.
        java.util.function.BiFunction<String,String,Map<String,String>> held=(id,sl)->Map.of("login","99887766","server","OctaFX-Demo","mode","demo",
            "positions","5550003|"+id+"|XAUUSD|BUY|0.01|100.03|"+sl+"|102|0.10");
        // The app moves to break-even before the fill report arrives: the MODIFY waits, then uses the real open price.
        broker.afterSignalSaved("brokeradmin","auto-signals","broker-it-managed",null,signal("broker-it-managed").toString());
        String managedId=(String)order("broker-it-managed").get("client_order_id");
        assertTrue(poll(token,demo).contains("|"+managedId+"|OPEN|"));
        var open=signal("broker-it-managed");var be=open.deepCopy().put("beMoved",true);
        broker.afterSignalSaved("brokeradmin","auto-signals","broker-it-managed",open.toString(),be.toString());
        assertFalse(poll(token,demo).contains("|MODIFY|"));
        jdbc.update("UPDATE broker_accounts SET enabled=false,mode='DRY_RUN' WHERE owner_username='brokeradmin'");
        report(token,Map.of("clientId",managedId,"status","FILLED","ticket","5550003","price","100.03","volume","0.01"));
        assertTrue(poll(token,held.apply(managedId,"99.5")).contains("|MODIFY|"),"break-even still sent with mirroring off");
        long managed=((Number)order("broker-it-managed").get("id")).longValue();
        String modifyId=jdbc.queryForObject("SELECT client_order_id FROM broker_orders WHERE parent_id=? AND action='MODIFY'",String.class,managed);
        report(token,Map.of("clientId",modifyId,"status","REJECTED","retcode","10016","message","invalid stops"));
        assertFalse(poll(token,held.apply(managedId,"99.5")).contains("|MODIFY|"),"waits before repeating");
        jdbc.update("UPDATE broker_orders SET updated_at=now()-interval '31 seconds' WHERE client_order_id=?",modifyId);
        assertTrue(poll(token,held.apply(managedId,"99.5")).contains("|"+modifyId+"|MODIFY|"),"rejected break-even is repeated");
        report(token,Map.of("clientId",modifyId,"status","DONE","price","100.03"));
        assertEquals(0,new java.math.BigDecimal("100.03").compareTo((java.math.BigDecimal)order("broker-it-managed").get("stop_loss")));
        // A rejected CLOSE is repeated until the position is gone.
        broker.afterSignalSaved("brokeradmin","auto-signals","broker-it-managed",be.toString(),be.deepCopy().put("status","CLOSED").toString());
        String exit=poll(token,held.apply(managedId,"100.03"));assertTrue(exit.contains("|CLOSE|"),exit);
        String exitId=jdbc.queryForObject("SELECT client_order_id FROM broker_orders WHERE parent_id=? AND action='CLOSE'",String.class,managed);
        report(token,Map.of("clientId",exitId,"status","REJECTED","retcode","10018","message","market closed"));
        jdbc.update("UPDATE broker_orders SET updated_at=now()-interval '31 seconds' WHERE client_order_id=?",exitId);
        assertTrue(poll(token,held.apply(managedId,"100.03")).contains("|"+exitId+"|CLOSE|"),"rejected close is repeated");
        report(token,Map.of("clientId",exitId,"status","REJECTED","retcode","10018"));
        jdbc.update("UPDATE broker_orders SET updated_at=now()-interval '31 seconds' WHERE client_order_id=?",exitId);
        assertFalse(poll(token,held.apply(managedId,"100.03")).contains("|CLOSE|"),"second pause is longer");
        // New entries are not taken while mirroring is off.
        broker.afterSignalSaved("brokeradmin","auto-signals","broker-it-off",null,signal("broker-it-off").toString());
        assertEquals(0,jdbc.queryForObject("SELECT count(*) FROM broker_orders WHERE signal_source_id='broker-it-off'",Integer.class));
        // A position missing from the terminal for 10 minutes frees its slot, and is taken back if it reappears.
        var none=Map.of("login","99887766","server","OctaFX-Demo","mode","demo","positions","");
        poll(token,none);assertEquals("FILLED",order("broker-it-managed").get("state"));
        long realNow=System.currentTimeMillis();broker.clock=()->realNow+BrokerMirrorService.MISSING_POSITION_MS+1000;
        try{poll(token,none);}finally{broker.clock=System::currentTimeMillis;}
        assertEquals("CLOSED",order("broker-it-managed").get("state"));assertNull(order("broker-it-managed").get("profit_usd"));
        poll(token,held.apply(managedId,"100.03"));assertEquals("FILLED",order("broker-it-managed").get("state"));
        assertTrue(jdbc.queryForList("SELECT state FROM broker_orders WHERE parent_id=? AND action='CLOSE'",String.class,managed).stream().noneMatch("CANCELLED"::equals));
        // Released again; this time the terminal reports the close late. The real result must reach the daily loss limit.
        poll(token,none);broker.clock=()->realNow+2*BrokerMirrorService.MISSING_POSITION_MS+5000;
        try{poll(token,none);}finally{broker.clock=System::currentTimeMillis;}
        assertEquals("CLOSED",order("broker-it-managed").get("state"));assertNull(order("broker-it-managed").get("profit_usd"));
        poll(token,Map.of("login","99887766","server","OctaFX-Demo","mode","demo","positions","","closes","5550003|"+managedId+"|99.10|-0.93|"+System.currentTimeMillis()/1000));
        assertEquals(0,new java.math.BigDecimal("-0.93").compareTo((java.math.BigDecimal)order("broker-it-managed").get("profit_usd")));
        // The app closes a trade while its position is missing: the close is sent as soon as the position is back.
        jdbc.update("UPDATE broker_accounts SET enabled=true,mode='EXECUTE',max_orders_per_day=50,max_open_positions=20 WHERE owner_username='brokeradmin'");
        putSignal(admin,"broker-it-back",signal("broker-it-back"));
        String backId=(String)order("broker-it-back").get("client_order_id");
        assertTrue(poll(token,demo).contains("|"+backId+"|OPEN|"));
        report(token,Map.of("clientId",backId,"status","FILLED","ticket","5550004","price","100.01","volume","0.01"));
        jdbc.update("UPDATE broker_orders SET state='CLOSED',closed_at=now() WHERE client_order_id=?",backId);
        putSignal(admin,"broker-it-back",signal("broker-it-back").put("status","CLOSED").put("pnl",1.15).put("exit",101.5).put("closedAt",System.currentTimeMillis()).put("updatedAt",System.currentTimeMillis()+1000));
        assertFalse(poll(token,none).contains("|CLOSE|"));
        String back="5550004|"+backId+"|XAUUSD|BUY|0.01|100.01|99.5|102|0.10";
        assertTrue(poll(token,Map.of("login","99887766","server","OctaFX-Demo","mode","demo","positions",back)).contains("|CLOSE|"));
        // Entries that cannot be sent do not hold up a stop move.
        jdbc.update("UPDATE broker_accounts SET enabled=false WHERE owner_username='brokeradmin'");
        String copy="INSERT INTO broker_orders(id,account_id,client_order_id,parent_id,action,signal_type,signal_source_id,signal_owner,symbol,broker_symbol,side,volume,stop_loss,state) SELECT nextval(pg_get_serial_sequence('broker_orders','id')),account_id,?,%s,?,signal_type,?,signal_owner,symbol,broker_symbol,side,volume,99.9,'QUEUED' FROM broker_orders WHERE client_order_id=?";
        for(int i=0;i<6;i++)jdbc.update(copy.formatted("NULL"),"RL-IT-WAIT-"+i,"OPEN","broker-it-wait-"+i,backId);
        jdbc.update(copy.formatted("id"),"RL-IT-MOVE","MODIFY","broker-it-back",backId);
        String moved=poll(token,Map.of("login","99887766","server","OctaFX-Demo","mode","demo","positions",back));
        assertTrue(moved.contains("|RL-IT-MOVE|MODIFY|"),moved);assertFalse(moved.contains("|OPEN|"),moved);
        jdbc.update("DELETE FROM broker_orders WHERE client_order_id LIKE 'RL-IT-WAIT-%'");
        jdbc.update("UPDATE broker_accounts SET enabled=true WHERE owner_username='brokeradmin'");
        // Silver: 0.01 app lot is 1 oz, but 0.01 Octa lot is 50 oz. Never sent 50 times too large.
        var silver=signal("broker-it-silver").put("sym","XAGUSD");
        broker.afterSignalSaved("brokeradmin","auto-signals","broker-it-silver",null,silver.toString());
        assertEquals("BLOCKED",order("broker-it-silver").get("state"));
        assertTrue(((String)order("broker-it-silver").get("state_reason")).contains("smallest order"));
        assertEquals(0,new java.math.BigDecimal("0.02").compareTo(BrokerMirrorService.brokerVolume("XAGUSD",java.math.BigDecimal.ONE)));

        // 4) Kill switch blocks new entries; audit trail holds every step.
        mvc.perform(post("/api/v1/broker/kill-switch").cookie(admin.cookies).header("X-CSRF-Token",admin.csrf).contentType(MediaType.APPLICATION_JSON)
            .content("{\"on\":true}")).andExpect(status().isOk()).andExpect(jsonPath("$.account.kill_switch").value(true));
        putSignal(admin,"broker-it-killed",signal("broker-it-killed"));
        assertEquals("BLOCKED",order("broker-it-killed").get("state"));
        var events=jdbc.queryForList("SELECT event FROM broker_order_events WHERE order_id=? ORDER BY id",String.class,o.get("id"));
        assertEquals(java.util.List.of("ORDER_CREATED","DISPATCHED","BROKER_REPORT","BROKER_CLOSED"),events);
        mvc.perform(get("/api/v1/broker/orders").cookie(admin.cookies)).andExpect(status().isOk()).andExpect(jsonPath("$[0].client_order_id").exists());

        // 5) Live confirmation is impossible while the server flag is off.
        mvc.perform(post("/api/v1/broker/live-confirmation").cookie(admin.cookies).header("X-CSRF-Token",admin.csrf).contentType(MediaType.APPLICATION_JSON)
            .content("{\"confirm\":true,\"accountLogin\":\"99887766\"}")).andExpect(status().isBadRequest());

        // Another admin's signals are not mirrored to this account.
        assertEquals(0,jdbc.queryForObject("SELECT count(*) FROM broker_orders WHERE signal_owner<>'brokeradmin'",Integer.class));
    }
}
