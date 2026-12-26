package com.riyanlab;
import com.fasterxml.jackson.databind.*;
import com.fasterxml.jackson.databind.node.*;
import org.junit.jupiter.api.Test;
import org.springframework.http.ResponseEntity;
import org.springframework.web.server.ResponseStatusException;
import java.time.*;
import java.util.concurrent.atomic.AtomicBoolean;
import static org.junit.jupiter.api.Assertions.*;
import static org.mockito.ArgumentMatchers.*;
import static org.mockito.Mockito.*;
class LongHistoryTest {
 private final ObjectMapper json=new ObjectMapper();
 private final long now=Instant.parse("2026-12-25T16:00:00Z").toEpochMilli();
 private ObjectNode yahoo(int days,String granularity){
  var root=json.createObjectNode();var r=root.putObject("chart").putArray("result").addObject();
  r.putObject("meta").put("dataGranularity",granularity);
  var t=r.putArray("timestamp");var q=r.putObject("indicators").putArray("quote").addObject();
  var o=q.putArray("open");var h=q.putArray("high");var l=q.putArray("low");var c=q.putArray("close");
  LocalDate last=LocalDate.of(2026,12,25);
  for(int i=days-1;i>=0;i--){t.add(last.minusDays(i).atStartOfDay(ZoneId.of("America/New_York")).toEpochSecond());o.add(100);h.add(102);l.add(99);c.add(101);}
  return root;
 }
 @Test void yahooDaysUseTheExchangeCalendarAndSkipFormingAndEmptyRows(){
  var root=yahoo(1201,"1d");var q=(ObjectNode)root.at("/chart/result/0/indicators/quote/0");
  ((ArrayNode)q.get("close")).set(1199,NullNode.instance);   // 24 Dec has no data
  ((ArrayNode)q.get("close")).set(1198,json.getNodeFactory().numberNode(105)); // close above high
  var bars=LongHistory.parseYahoo(root,now);
  assertEquals(1199,bars.size());
  assertNull(bars.get(LocalDate.of(2026,12,25).toEpochDay()),"today is still forming");
  assertNull(bars.get(LocalDate.of(2026,12,24).toEpochDay()));
  assertEquals(105,bars.get(LocalDate.of(2026,12,23).toEpochDay()).h());
  assertNotNull(bars.get(LocalDate.of(2026,7,1).toEpochDay()),"summer midnight stays on its own day");
  assertThrows(RuntimeException.class,()->LongHistory.parseYahoo(yahoo(1201,"1mo"),now));
  assertThrows(RuntimeException.class,()->LongHistory.parseYahoo(yahoo(20,"1d"),now));
 }
 @Test void metalsAreCachedAndTheLastGoodCopySurvivesAnOutage(){
  var market=mock(MarketDataController.class);var down=new AtomicBoolean();long[] time={now};
  when(market.publicData(anyString())).thenAnswer(c->down.get()||c.getArgument(0).toString().contains("bank.gov.ua")?ResponseEntity.status(503).body("{}"):ResponseEntity.ok(yahoo(1201,"1d").toString()));
  var feed=new LongHistory(null,market,json,false);feed.clock=()->time[0];
  assertEquals(1200,feed.history("XAUUSD").path("bars").size());feed.history("XAUUSD");
  verify(market,times(1)).publicData(contains("GC=F?interval=1d&range=25y"));
  down.set(true);time[0]+=LongHistory.FRESH_MS;
  var stale=feed.history("XAUUSD");assertTrue(stale.path("stale").asBoolean());assertEquals(1200,stale.path("bars").size());
  feed.history("XAUUSD");verify(market,times(2)).publicData(contains("yahoo")); // waits before retrying
  assertThrows(ResponseStatusException.class,()->feed.history("XAGUSD"),"no copy yet and provider down");
  assertThrows(ResponseStatusException.class,()->feed.history("EURUSD"));
 }
 @Test void bitcoinPagesFromTheStartThenOnlyRefreshesTheEnd(){
  // The allowlist checks dates against the real clock, so this test starts two days before it.
  long now=System.currentTimeMillis()-2*LongHistory.DAY;var market=mock(MarketDataController.class);long[] time={now};
  when(market.publicData(anyString())).thenAnswer(c->{
   String url=c.getArgument(0);assertNotNull(MarketDataController.allowed(url),url);
   long from=Instant.parse(url.replaceAll(".*start=([^&]+)&.*","$1")).getEpochSecond(),to=Instant.parse(url.replaceAll(".*end=","")).getEpochSecond();
   var rows=json.createArrayNode();for(long t=from;t<=to;t+=86400)rows.addArray().add(t).add(90).add(110).add(95).add(105).add(1);
   return ResponseEntity.ok(rows.toString());});
  var feed=new LongHistory(null,market,json,false);feed.clock=()->time[0];
  var bars=feed.history("BTCUSD").path("bars");long today=now/LongHistory.DAY;
  assertEquals(today-LongHistory.BTC_START,bars.size());
  var last=bars.get(bars.size()-1);assertEquals(today-1,last.get(0).asLong());
  assertEquals("[95.0,110.0,90.0,105.0]","["+last.get(1)+","+last.get(2)+","+last.get(3)+","+last.get(4)+"]");
  int first=mockingDetails(market).getInvocations().size();time[0]+=LongHistory.DAY;
  assertEquals(bars.size()+1,feed.history("BTCUSD").path("bars").size());
  assertEquals(first+1,mockingDetails(market).getInvocations().size());
 }
 @Test void bitcoinContinuesFromTheFailedPage(){
  long now=System.currentTimeMillis()-LongHistory.DAY;var market=mock(MarketDataController.class);long[] time={now};int[] calls={0};
  when(market.publicData(anyString())).thenAnswer(c->{
   if(++calls[0]==5)return ResponseEntity.status(503).body("{}");
   String url=c.getArgument(0);long from=Instant.parse(url.replaceAll(".*start=([^&]+)&.*","$1")).getEpochSecond(),to=Instant.parse(url.replaceAll(".*end=","")).getEpochSecond();
   var rows=json.createArrayNode();for(long t=from;t<=to;t+=86400)rows.addArray().add(t).add(90).add(110).add(95).add(105).add(1);
   return ResponseEntity.ok(rows.toString());});
  var feed=new LongHistory(null,market,json,false);feed.clock=()->time[0];
  assertThrows(ResponseStatusException.class,()->feed.history("BTCUSD"),"a partial history is never served");
  time[0]+=LongHistory.RETRY_MS;
  assertEquals(time[0]/LongHistory.DAY-LongHistory.BTC_START,feed.history("BTCUSD").path("bars").size());
  assertTrue(calls[0]<=Math.ceil((time[0]/LongHistory.DAY-LongHistory.BTC_START)/300d)+2,"earlier pages are not read again: "+calls[0]);
 }
 @Test void longDailyRangeIsOnlyForGoldAndSilver(){
  String base="https://query1.finance.yahoo.com/v8/finance/chart/";
  assertNotNull(MarketDataController.allowed(base+"SI=F?interval=1d&range=25y"));
  for(String bad:new String[]{"PL=F?interval=1d&range=25y","GC=F?interval=1m&range=25y","GC=F?interval=1d&range=max"})
   assertThrows(RuntimeException.class,()->MarketDataController.allowed(base+bad));
 }
 private org.springframework.http.ResponseEntity<String> official(String url,java.util.function.LongToDoubleFunction dollars){
  var day=java.time.format.DateTimeFormatter.BASIC_ISO_DATE;String code=url.replaceAll(".*valcode=([a-z]+).*","$1");
  LocalDate from=LocalDate.parse(url.replaceAll(".*start=(\\d+).*","$1"),day),to=LocalDate.parse(url.replaceAll(".*end=(\\d+).*","$1"),day);
  var rows=json.createArrayNode();
  for(LocalDate d=from;!d.isAfter(to);d=d.plusDays(1))rows.addObject().put("exchangedate",d.format(java.time.format.DateTimeFormatter.ofPattern("dd.MM.yyyy"))).put("cc",code.toUpperCase())
   .put("units",code.equals("usd")?1:10).put("rate",code.equals("usd")?40:40*10*dollars.applyAsDouble(d.toEpochDay()));
  return ResponseEntity.ok(rows.toString());
 }
 @Test void officialMetalRatesBecomeDollarPricesOnTheDayTheyWereSet(){
  var market=mock(MarketDataController.class);long[] time={now};long monday=LocalDate.of(2026,12,21).toEpochDay(),glitch=LocalDate.of(2022,7,21).toEpochDay();
  when(market.publicData(anyString())).thenAnswer(c->{String url=c.getArgument(0);assertNotNull(MarketDataController.allowed(url),url);return official(url,d->d==monday?3650:d==glitch?2900:3600);});
  var feed=new LongHistory(null,market,json,false);feed.clock=()->time[0];
  var out=feed.history("XAUUSD");var bars=new java.util.HashMap<Long,Double>();out.path("bars").forEach(b->bars.put(b.get(0).asLong(),b.get(4).asDouble()));
  assertTrue(out.path("closesOnly").asBoolean());assertFalse(out.path("futures").asBoolean());assertTrue(out.path("source").asText().contains("National Bank of Ukraine"));
  assertEquals(3650,bars.get(monday-3),1e-9,"Monday's rate was set on Friday");assertEquals(3600,bars.get(monday),1e-9);
  assertFalse(bars.containsKey(glitch-1),"one-day rate mismatch is dropped");assertFalse(bars.containsKey(monday-1),"no weekend days");
  assertNull(bars.get(LocalDate.of(2026,12,25).toEpochDay()),"today is not finished");
  verify(market,never()).publicData(contains("yahoo"));
  int first=mockingDetails(market).getInvocations().size();time[0]+=LongHistory.FRESH_MS;feed.history("XAUUSD");
  assertEquals(first+2,mockingDetails(market).getInvocations().size(),"a refresh reads only the newest days");
 }
 @Test void officialRateRequestsAreBounded(){
  String base="https://bank.gov.ua/NBU_Exchange/exchange_site?";
  assertNotNull(MarketDataController.allowed(base+"start=20150101&end=20261225&valcode=xag&sort=exchangedate&order=asc&json"));
  for(String bad:new String[]{"start=20150101&end=20261225&valcode=eur&sort=exchangedate&order=asc&json","start=19000101&end=20261225&valcode=xau&sort=exchangedate&order=asc&json","start=20261225&end=20150101&valcode=xau&sort=exchangedate&order=asc&json","start=20150101&end=20261225&valcode=xau"})
   assertThrows(RuntimeException.class,()->MarketDataController.allowed(base+bad));
 }
}
