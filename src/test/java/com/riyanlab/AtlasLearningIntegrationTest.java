package com.riyanlab;
import com.fasterxml.jackson.databind.ObjectMapper;
import com.fasterxml.jackson.databind.node.ArrayNode;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.condition.EnabledIfEnvironmentVariable;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.boot.test.context.SpringBootTest;
import org.springframework.boot.test.mock.mockito.MockBean;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.web.server.ResponseStatusException;
import java.time.Instant;
import java.util.*;
import static org.junit.jupiter.api.Assertions.*;
import static org.mockito.ArgumentMatchers.any;
import static org.mockito.Mockito.*;
@SpringBootTest(properties={"app.background.initial-delay=3600000","app.lead.initial-delay=3600000","app.learning.initial-delay=3600000"})
@EnabledIfEnvironmentVariable(named="RIYAN_INTEGRATION_TEST",matches="true")
class AtlasLearningIntegrationTest {
 @Autowired AtlasLearning learning;@Autowired JdbcTemplate jdbc;@Autowired ObjectMapper json;
 @MockBean LeadAgent lead;@MockBean BackgroundFeeds feeds;
 ArrayNode bars(int n,long ms,long end,double drift){
  var a=json.createArrayNode();double c=2600;
  for(int i=0;i<n;i++){double o=c;c+=drift+Math.sin(i/5.0)*1.5;a.addObject().put("t",end-(n-i)*ms).put("ms",ms).put("o",o).put("h",Math.max(o,c)+0.8).put("l",Math.min(o,c)-0.8).put("c",c).put("v",100+i%7);}
  return a;
 }
 @Test void weeklyReviewStoresSuggestionsAndOnlyAnAdminDecisionAppliesThem()throws Exception{
  long end=Math.floorDiv(System.currentTimeMillis(),14_400_000L)*14_400_000L;
  var snap=json.createObjectNode();
  for(String sym:LeadAgent.SYMS){var b=snap.putObject(sym).put("price",2650).putObject("bars");
   b.set("15m",bars(700,900_000L,end,0.05));b.set("1h",bars(300,3_600_000L,end,0.2));b.set("4h",bars(300,14_400_000L,end,0.8));}
  when(lead.marketSnapshot(any())).thenReturn(snap);
  when(feeds.calendarStatus()).thenReturn(Map.of("ready",false));
  learning.runReview(Instant.now());
  var week=AtlasLearning.weekOf(Instant.now());
  assertEquals(1,jdbc.queryForObject("SELECT count(*) FROM agent_weekly_reviews WHERE week=?",Integer.class,week));
  var review=json.readTree(jdbc.queryForObject("SELECT review::text FROM agent_weekly_reviews WHERE week=?",String.class,week));
  assertTrue(review.path("assets").path("XAUUSD").path("lines").isArray(),"per-asset lines are stored");
  assertFalse(review.path("assets").path("XAUUSD").has("taken"),"trade rows are not stored");

  // A suggestion does nothing until an admin approves it.
  jdbc.update("INSERT INTO agent_lessons(week,symbol,rule,value,title,evidence) VALUES(?,'XAGUSD','skipSession','Asia','Skip Asia','test evidence') ON CONFLICT DO NOTHING",week);
  long id=jdbc.queryForObject("SELECT id FROM agent_lessons WHERE week=? AND symbol='XAGUSD' AND rule='skipSession' AND value='Asia'",Long.class,week);
  assertFalse(learning.active().has("XAGUSD"),"suggested is not active");
  var admin=new AuthService.Identity(1,"testadmin","admin");
  learning.decide(admin,id,"approve");
  assertEquals("[\"Asia\"]",learning.active().path("XAGUSD").path("skipSessions").toString());
  assertEquals(1,jdbc.queryForObject("SELECT count(*) FROM audit_events WHERE record_type='agent-lesson' AND source_id=?",Integer.class,Long.toString(id)));
  var twice=assertThrows(ResponseStatusException.class,()->learning.decide(admin,id,"approve"));assertEquals(409,twice.getStatusCode().value());
  // A rerun of the review keeps the decision.
  learning.runReview(Instant.now());
  assertEquals("APPROVED",jdbc.queryForObject("SELECT status FROM agent_lessons WHERE id=?",String.class,id));
  learning.decide(admin,id,"retire");
  assertFalse(learning.active().has("XAGUSD"),"retired lessons stop applying");
  assertEquals(400,assertThrows(ResponseStatusException.class,()->learning.decide(admin,id,"place-order")).getStatusCode().value());
  var view=learning.view(new AuthService.Identity(2,"someone","user"));
  assertEquals(false,view.get("canDecide"));assertNotNull(view.get("review"));
 }
}
