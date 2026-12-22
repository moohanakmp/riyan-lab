package com.riyanlab;
import com.fasterxml.jackson.databind.ObjectMapper;
import org.junit.jupiter.api.Test;
import static org.junit.jupiter.api.Assertions.*;
import static org.mockito.Mockito.*;
class BackgroundFeedsTest {
 private final ObjectMapper json=new ObjectMapper();
 @Test void oneFailedTimeframeDoesNotDiscardHealthyHistory()throws Exception{
  var market=mock(MarketDataController.class);
  when(market.publicData(anyString())).thenAnswer(call->{
   String url=call.getArgument(0);
   if(url.contains("granularity=300&"))return org.springframework.http.ResponseEntity.status(503).body("5m unavailable");
   int seconds=url.contains("granularity=900&")?900:3600;
   long t=(System.currentTimeMillis()/1000/seconds-2)*seconds;
   return org.springframework.http.ResponseEntity.ok("[["+t+",99,102,100,101,12]]");
  });
  var result=new BackgroundFeeds(market,json).instrument("BTCUSD");
  assertFalse(result.path("bars").path("15m").isEmpty());
  assertFalse(result.path("bars").path("1h").isEmpty());
  assertTrue(result.path("frameErrors").has("5m"));assertTrue(result.has("scalpError"));
 }
 @Test void failedFifteenMinuteFeedFallsBackToCompleteFiveMinuteGroups()throws Exception{
  var market=mock(MarketDataController.class);
  when(market.publicData(anyString())).thenAnswer(call->{
   String url=call.getArgument(0);
   if(url.contains("granularity=900&"))return org.springframework.http.ResponseEntity.status(503).body("15m unavailable");
   int seconds=url.contains("granularity=300&")?300:3600;
   long t=(System.currentTimeMillis()/1000/900-10)*900;
   var rows=json.createArrayNode();for(int i=0;i<6;i++)rows.addArray().add(t+i*seconds).add(99).add(102).add(100).add(101).add(12);
   return org.springframework.http.ResponseEntity.ok(rows.toString());
  });
  var result=new BackgroundFeeds(market,json).instrument("BTCUSD");
  assertEquals(2,result.path("bars").path("15m").size());
  assertTrue(result.path("frameErrors").has("15m"));assertFalse(result.has("scalpError"));
  var five=result.path("five").deepCopy();((com.fasterxml.jackson.databind.node.ArrayNode)five).remove(1);
  assertEquals(1,new BackgroundFeeds(null,json).aggregatePeriod(five,300000,3).size(),"missing candles cannot be interpolated");
 }
 @Test void allHistoriesFinishBeforeAnyQuoteIsFetched(){
  var finished=new java.util.concurrent.atomic.AtomicInteger();
  var early=new java.util.concurrent.atomic.AtomicBoolean();
  var feeds=new BackgroundFeeds(null,json){
   @Override com.fasterxml.jackson.databind.node.ObjectNode instrument(String sym){finished.incrementAndGet();return json.createObjectNode();}
   @Override void refreshQuote(String sym,com.fasterxml.jackson.databind.node.ObjectNode out){
    if(finished.get()!=3)early.set(true);out.put("price",100).put("quoteAt",System.currentTimeMillis());
   }
  };
  var result=feeds.snapshot();assertFalse(early.get());
  for(String sym:java.util.List.of("XAUUSD","XAGUSD","BTCUSD"))assertEquals(100,result.path(sym).path("price").asInt());
 }
 @Test void metalBasisUsesTheOneMinuteBarNextToTheQuote(){
  long now=System.currentTimeMillis(),t=now/60000*60000-60000;
  var market=mock(MarketDataController.class);
  when(market.publicData(anyString())).thenAnswer(call->{
   String url=call.getArgument(0);
   if(!url.contains("bar=1m"))return org.springframework.http.ResponseEntity.status(503).body("x");
   return org.springframework.http.ResponseEntity.ok("{\"code\":\"0\",\"data\":[[\""+t+"\",\"4010\",\"4013\",\"4009\",\"4012\",\"5\",\"5\",\"5\",\"1\"],[\""+(t-60000)+"\",\"4008\",\"4011\",\"4007\",\"4010\",\"5\",\"5\",\"5\",\"1\"]]}");
  });
  var five=json.createArrayNode();five.addObject().put("t",t-14*60000).put("c",4000.0); // 15 min stale: must NOT set the basis
  var feeds=new BackgroundFeeds(market,json);
  assertEquals(4010.0/4012.0,feeds.metalBasis("XAUUSD",4010,now,five,now),1e-12);
  // 1m bar unavailable: keep the recent factor instead of absorbing drift from the stale 5m close.
  when(market.publicData(anyString())).thenReturn(org.springframework.http.ResponseEntity.status(503).body("down"));
  assertEquals(4010.0/4012.0,feeds.metalBasis("XAUUSD",4020,now+5000,five,now+5000),1e-12);
  // No recent factor at all (fresh start): fall back to the last 5m close.
  assertEquals(4020.0/4000.0,new BackgroundFeeds(market,json).metalBasis("XAGUSD",4020,now,five,now),1e-12);
 }
 @Test void failedQuoteDoesNotLeaveAnOldPriceAvailable(){
  var market=mock(MarketDataController.class);
  when(market.publicData(anyString())).thenReturn(org.springframework.http.ResponseEntity.status(503).body("unavailable"));
  var out=json.createObjectNode().put("price",100).put("quoteAt",System.currentTimeMillis());
  new BackgroundFeeds(market,json).refreshQuote("BTCUSD",out);
  assertFalse(out.has("price"));assertFalse(out.has("quoteAt"));assertTrue(out.has("quoteError"));
 }
 @Test void historyValidationRejectsFormingMalformedAndConflictingBars()throws Exception{
  long t=1792375200000L;t=t/300000*300000;
  var rows=json.readTree("[["+(t/1000)+",99,102,100,101,12]]");
  assertEquals(0,BackgroundFeeds.normalize(rows,300000,t+1000,true,json).size());
  assertEquals(1,BackgroundFeeds.normalize(rows,300000,t+300000,true,json).size());
  var bad=json.readTree("[["+(t/1000)+",103,102,100,101,12]]");
  assertThrows(IllegalArgumentException.class,()->BackgroundFeeds.normalize(bad,300000,Long.MAX_VALUE,true,json));
  var conflict=json.readTree("[["+(t/1000)+",99,102,100,101,12],["+(t/1000)+",99,102,100,101,13]]");
  assertThrows(IllegalArgumentException.class,()->BackgroundFeeds.normalize(conflict,300000,Long.MAX_VALUE,true,json));
 }
 @Test void fourHourAggregationRequiresAllFourConsecutiveHours(){
  var feed=new BackgroundFeeds(null,json);var bars=json.createArrayNode();long start=1792368000000L/14400000*14400000;
  for(int i=0;i<4;i++)bars.addObject().put("t",start+i*3600000).put("o",100).put("h",102).put("l",99).put("c",101).put("v",10);
  assertEquals(1,feed.aggregate(bars,4).size());bars.remove(1);assertEquals(0,feed.aggregate(bars,4).size());
 }
 @Test void metalQuotesUseOkxSpotIndexTimeAndRejectWrongOrStaleData(){
  long now=java.time.Instant.parse("2026-11-30T16:22:00Z").toEpochMilli();
  assertEquals(3638.19,BackgroundFeeds.metalIndexQuote(index("XAU",3638.19,now-900),"XAUUSD",now)[0]);
  assertEquals(now-900,(long)BackgroundFeeds.metalIndexQuote(index("XAU",3638.19,now-900),"XAUUSD",now)[1]);
  assertThrows(RuntimeException.class,()->BackgroundFeeds.metalIndexQuote(index("XAU",3638.19,now-900),"XAGUSD",now));
  assertThrows(RuntimeException.class,()->BackgroundFeeds.metalIndexQuote(index("XAU",3638.19,now-30000),"XAUUSD",now));
  assertThrows(RuntimeException.class,()->BackgroundFeeds.metalIndexQuote(index("XAU",3638.19,now+6000),"XAUUSD",now));
  assertEquals(now,(long)BackgroundFeeds.metalIndexQuote(index("XAU",3638.19,now+2000),"XAUUSD",now)[1],"small clock skew is clamped, never future-dated");
  assertThrows(RuntimeException.class,()->BackgroundFeeds.metalIndexQuote(json.createObjectNode().put("code","51001"),"XAUUSD",now));
 }
 private com.fasterxml.jackson.databind.node.ObjectNode index(String code,double price,long at){
  var q=json.createObjectNode().put("code","0");q.putArray("data").addObject().put("instId",code+"-USD").put("idxPx",String.valueOf(price)).put("ts",String.valueOf(at));return q;
 }
 private BackgroundFeeds timedFeeds(MarketDataController market,long[] clock){
  return new BackgroundFeeds(market,json){@Override long clock(){return clock[0];}};
 }
 @Test void metalQuoteComesFromOkxSpotIndexNotFutures(){
  long t0=java.time.Instant.parse("2026-11-30T16:22:00Z").toEpochMilli();long[] clock={t0+1000};
  var market=mock(MarketDataController.class);
  when(market.publicData(anyString())).thenAnswer(inv->{String url=inv.getArgument(0);
   return url.contains("index-tickers")?org.springframework.http.ResponseEntity.ok(index("XAU",3638.19,t0).toString()):org.springframework.http.ResponseEntity.status(503).body("{}");});
  var out=json.createObjectNode();timedFeeds(market,clock).refreshQuote("XAUUSD",out);
  assertEquals(3638.19,out.path("price").asDouble());assertEquals(t0,out.path("quoteAt").asLong());
  verify(market).publicData("https://www.okx.com/api/v5/market/index-tickers?instId=XAU-USD");
  verify(market,never()).publicData(contains("gold-api"));
 }
 @Test void staleIndexQuoteIsRejectedNotShownAsCurrent(){
  long t0=java.time.Instant.parse("2026-11-30T16:22:00Z").toEpochMilli();long[] clock={t0+31000};
  var market=mock(MarketDataController.class);
  when(market.publicData(anyString())).thenReturn(org.springframework.http.ResponseEntity.ok(index("XAG",43.17,t0).toString()));
  var out=json.createObjectNode().put("price",1).put("quoteAt",1);timedFeeds(market,clock).refreshQuote("XAGUSD",out);
  assertFalse(out.has("price"));assertTrue(out.has("quoteError"));
 }
 @Test void failedSpotQuoteNeverLeavesRawPerpBars()throws Exception{
  var market=mock(MarketDataController.class);
  when(market.publicData(anyString())).thenReturn(org.springframework.http.ResponseEntity.status(503).body("index down"));
  var feeds=new BackgroundFeeds(market,json);
  java.util.function.Supplier<com.fasterxml.jackson.databind.node.ObjectNode> perp=()->{var out=json.createObjectNode();
   for(var list:java.util.List.of(out.putArray("five"),out.putObject("bars").putArray("15m")))list.addObject().put("t",0).put("o",2010).put("h",2010).put("l",2010).put("c",2010);return out;};
  var none=perp.get();feeds.refreshQuote("XAUUSD",none);
  assertFalse(none.has("five"));assertTrue(none.path("bars").isEmpty());assertTrue(none.has("scalpError"));assertFalse(none.has("price"));
  // With a recently measured basis the same bars are moved to spot instead.
  feeds.metalBasis("XAUUSD",2000,0,none,System.currentTimeMillis());
  var field=BackgroundFeeds.class.getDeclaredField("lastBasis");field.setAccessible(true);
  @SuppressWarnings("unchecked") var basis=(java.util.Map<String,double[]>)field.get(feeds);
  basis.put("XAUUSD",new double[]{2000d/2010,System.currentTimeMillis()});
  var known=perp.get();feeds.refreshQuote("XAUUSD",known);
  assertEquals(2000,known.path("five").path(0).path("l").asDouble(),1e-6);assertEquals(2000,known.path("bars").path("15m").path(0).path("c").asDouble(),1e-6);
  assertFalse(known.has("price"),"no quote is invented");
 }
}
