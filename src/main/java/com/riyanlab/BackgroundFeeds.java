package com.riyanlab;

import com.fasterxml.jackson.databind.*;
import com.fasterxml.jackson.databind.node.*;
import org.springframework.stereotype.Component;
import java.net.URI;
import java.net.http.*;
import java.time.*;
import java.util.*;
import java.util.concurrent.*;

@Component
public class BackgroundFeeds {
    private final MarketDataController market;
    private final ObjectMapper json;
    private final MetalHistory metals;
    private final EconomicCalendar schedule;
    @org.springframework.beans.factory.annotation.Autowired
    public BackgroundFeeds(MarketDataController market,ObjectMapper json,EconomicCalendar schedule){this.market=market;this.json=json;this.schedule=schedule;this.metals=new MetalHistory(null,market,json);}
    BackgroundFeeds(MarketDataController market,ObjectMapper json){this(market,json,null);}
    private JsonNode get(String url)throws Exception{
        var response=market.publicData(url);
        if(!response.getStatusCode().is2xxSuccessful())throw new IllegalStateException("Provider unavailable: "+response.getBody());
        return json.readTree(response.getBody());
    }
    public Map<String,Object> calendar(){return schedule.view();}
    public Map<String,Object> calendarStatus(){return schedule.peek();}
    public ObjectNode snapshot(){
        ObjectNode out=json.createObjectNode();
        try(var pool=Executors.newFixedThreadPool(3)){
            var jobs=new LinkedHashMap<String,Future<ObjectNode>>();
            for(String sym:List.of("XAUUSD","XAGUSD","BTCUSD"))jobs.put(sym,pool.submit(()->instrument(sym)));
            jobs.forEach((sym,f)->{try{out.set(sym,f.get(65,TimeUnit.SECONDS));}catch(Exception e){f.cancel(true);out.set(sym,json.createObjectNode().put("error","Market snapshot timed out"));}});
            // Fetch quotes only after every history task has finished. A slow metal
            // history must not age an already-fetched BTC quote out of its 30s gate.
            var quotes=new LinkedHashMap<String,Future<?>>();
            for(String sym:List.of("XAUUSD","XAGUSD","BTCUSD")){
                ObjectNode instrument=(ObjectNode)out.get(sym);
                quotes.put(sym,pool.submit(()->refreshQuote(sym,instrument)));
            }
            quotes.forEach((sym,f)->{try{f.get(30,TimeUnit.SECONDS);}catch(Exception e){f.cancel(true);((ObjectNode)out.get(sym)).put("quoteError","Quote request timed out");}});
        }
        return out;
    }
    ObjectNode instrument(String sym){
        var out=json.createObjectNode();var bars=out.putObject("bars");
        boolean btc=sym.equals("BTCUSD");
        out.put("source",btc?"Coinbase BTC/USD":"OKX "+(sym.equals("XAUUSD")?"XAU":"XAG")+"/USDT perp");
        var errors=out.putObject("frameErrors");
        for(String tf:List.of("5m","15m","1h","4h")){
            try{
                if(btc&&tf.equals("4h")){bars.set(tf,aggregate(bars.path("1h"),4));continue;}
                int minutes=Map.of("5m",5,"15m",15,"1h",60,"4h",240).get(tf);
                int count=tf.equals("15m")?700:tf.equals("1h")?(btc?400:300):300;
                ArrayNode normalized;
                if(btc){
                    long until=Math.floorDiv(System.currentTimeMillis(),minutes*60000L)*minutes*60000L;
                    var raw=json.createArrayNode();long cursor=until;
                    for(int remaining=count;remaining>0;remaining-=300){
                        long from=cursor-Math.min(remaining,300)*minutes*60000L;
                        var response=get("https://api.exchange.coinbase.com/products/BTC-USD/candles?granularity="+(minutes*60)+"&start="+Instant.ofEpochMilli(from)+"&end="+Instant.ofEpochMilli(cursor-1000));
                        if(!response.isArray())throw new IllegalStateException("Invalid Coinbase history");
                        response.forEach(raw::add);cursor=from;
                    }
                    normalized=normalize(raw,minutes*60000L,System.currentTimeMillis(),true,json);
                }else{
                    normalized=metals.candles(sym,tf,count);
                }
                if(tf.equals("5m"))out.set("five",normalized);else bars.set(tf,normalized);
            }catch(Exception e){errors.put(tf,safeError(e));if(tf.equals("5m"))out.put("scalpError",safeError(e));}
        }
        // Complete 5m candles are an exact fallback, never interpolated history.
        if(bars.path("15m").isEmpty()&&!out.path("five").isEmpty())
            bars.set("15m",aggregatePeriod(out.path("five"),300000L,3));
        if(!errors.isEmpty())out.put("error","Some candle timeframes unavailable; see frameErrors");
        return out;
    }
    void refreshQuote(String sym,ObjectNode out){
        boolean btc=sym.equals("BTCUSD"),rebased=false;
        try{
            // Metals: OKX spot index (updates about every second). gold-api.com was dropped on 2026-11-30:
            // it matched COMEX futures (Yahoo GC=F), ~$22 (0.6%) above spot that day, so
            // re-based candles and every signal level were that far from OANDA/MT5. Same source as the browser.
            String url=btc?"https://api.exchange.coinbase.com/products/BTC-USD/ticker":metalQuoteUrl(sym);
            var q=get(url);long now=clock();
            double price;long at;
            if(btc){price=q.path("price").asDouble(Double.NaN);at=Instant.parse(q.path("time").asText()).toEpochMilli();}
            else{double[] v=metalIndexQuote(q,sym,now);price=v[0];at=(long)v[1];}
            if(!Double.isFinite(price)||price<=0||now-at>=30000||at>now+5000)throw new IllegalStateException("Quote stale or invalid");
            out.put("price",price).put("quoteAt",at);
            if(!btc){
                // Perp bars are re-based to the spot quote (same rule as the browser's calibrateMetal and Low Profit feed).
                // The ratio comes from the 1m perp bar that closed next to the quote time, so up to 15 min of real
                // movement is no longer mistaken for basis. All frames get the same factor, so server Auto signals
                // see the same prices as the browser (2026-11-25 review 1.2/1.3).
                var five=out.path("five");
                double ratio=metalBasis(sym,price,at,five,now);
                if(!(ratio>.9&&ratio<1.1)){out.remove("five");out.put("scalpError","Quote / candle mismatch exceeds 10%");out.put("error","Quote / candle mismatch exceeds 10%");}
                else{rebase(out,ratio);rebased=true;}
            }
        }catch(Exception e){if(e instanceof InterruptedException)Thread.currentThread().interrupt();out.remove(List.of("price","quoteAt"));out.put("quoteError",safeError(e));
            // Raw perp bars sit dollars away from spot, so an open trade could be closed on a level spot never touched.
            // Without a quote, use the last measured basis; with none, give the scanner no metal bars at all.
            if(!btc&&!rebased){
                double[] prev=lastBasis.get(sym);
                if(prev!=null&&clock()-prev[1]<BASIS_REUSE_MS)rebase(out,prev[0]);
                else{out.remove("five");out.putObject("bars");out.put("scalpError","Spot quote unavailable; candles not used");}
            }
        }
    }
    static final long BASIS_REUSE_MS=30*60_000L;
    private static void rebase(ObjectNode out,double ratio){
        out.put("basis",ratio);
        for(var k:out.path("five"))scale((ObjectNode)k,ratio);
        for(String tf:List.of("15m","1h","4h"))for(var k:out.path("bars").path(tf))scale((ObjectNode)k,ratio);
    }
    private final Map<String,double[]> lastBasis=new ConcurrentHashMap<>(); // sym -> {factor, at}
    private static void scale(ObjectNode k,double f){for(String key:List.of("o","h","l","c"))k.put(key,k.path(key).asDouble()*f);}
    /** Spot / perp factor measured at (nearly) the same moment, lightly smoothed. Falls back to the last 5m close. */
    double metalBasis(String sym,double spot,long quoteAt,JsonNode five,long now){
        double nf=Double.NaN;
        try{
            JsonNode one=metals.candles(sym,"1m",3);JsonNode last=one.path(one.size()-1);
            long end=last.path("t").asLong()+60_000L;
            if(Math.abs(quoteAt-end)<=120_000L&&last.path("c").asDouble()>0)nf=spot/last.path("c").asDouble();
        }catch(Exception ignored){/* 1m bar unavailable: use the fallback below */}
        double[] prev=lastBasis.get(sym);
        if(!Double.isFinite(nf)){
            if(prev!=null&&now-prev[1]<10*60_000L)return prev[0];
            return five.isEmpty()?Double.NaN:spot/five.path(five.size()-1).path("c").asDouble();
        }
        double f=prev!=null&&now-prev[1]<10*60_000L&&Math.abs(nf/prev[0]-1)<0.003?prev[0]*0.7+nf*0.3:nf;
        lastBasis.put(sym,new double[]{f,now});
        return f;
    }
    long clock(){return System.currentTimeMillis();}
    private String safeError(Exception e){return e.getMessage()==null?"Market data unavailable":e.getMessage().substring(0,Math.min(240,e.getMessage().length()));}
    static String metalQuoteUrl(String sym){
        return "https://www.okx.com/api/v5/market/index-tickers?instId="+(sym.equals("XAUUSD")?"XAU":"XAG")+"-USD";
    }
    /** {price, providerTimeMs} from an OKX index ticker. Rejects the wrong instrument, bad values, >5 s future or >=30 s old. */
    static double[] metalIndexQuote(JsonNode quote,String symbol,long now){
        String inst=(symbol.equals("XAUUSD")?"XAU":"XAG")+"-USD";
        JsonNode d=quote.path("data").path(0);
        double price=Double.parseDouble(d.path("idxPx").asText("NaN"));long at=Long.parseLong(d.path("ts").asText("-1"));
        if(!"0".equals(quote.path("code").asText())||!inst.equals(d.path("instId").asText())||!Double.isFinite(price)||price<=0||at<=0||at>now+5000||now-at>=30000)
            throw new IllegalArgumentException("Metal quote stale or invalid");
        return new double[]{price,Math.min(at,now)};
    }
    static ArrayNode normalize(JsonNode raw,long ms,long now,boolean coinbase,ObjectMapper json){
        var sorted=new TreeMap<Long,ObjectNode>();
        if(!raw.isArray())throw new IllegalArgumentException("Invalid candle response");
        for(var r:raw){
            if(!r.isArray()||r.size()<6)throw new IllegalArgumentException("Malformed candle");
            long t=r.path(0).asLong(-1)*(coinbase?1000:1);double o=r.path(coinbase?3:1).asDouble(Double.NaN),h=r.path(coinbase?2:2).asDouble(Double.NaN),l=r.path(coinbase?1:3).asDouble(Double.NaN),c=r.path(4).asDouble(Double.NaN),v=r.path(5).asDouble(Double.NaN);
            if(t<=0||t%ms!=0||!Double.isFinite(o+h+l+c+v)||Math.min(Math.min(o,h),Math.min(l,c))<=0||v<0||h<Math.max(o,Math.max(c,l))||l>Math.min(o,Math.min(c,h)))throw new IllegalArgumentException("Invalid OHLC");
            if(t+ms>now)continue;
            var k=json.createObjectNode().put("t",t).put("ms",ms).put("o",o).put("h",h).put("l",l).put("c",c).put("v",v).put("complete",true);
            if(sorted.containsKey(t)&&!sorted.get(t).equals(k))throw new IllegalArgumentException("Conflicting candle");
            sorted.put(t,k);
        }
        var out=json.createArrayNode();sorted.values().forEach(out::add);return out;
    }
    ArrayNode aggregate(JsonNode bars,int hours){
        return aggregatePeriod(bars,3600000L,hours);
    }
    ArrayNode aggregatePeriod(JsonNode bars,long sourceMs,int count){
        var out=json.createArrayNode();long ms=count*sourceMs;var groups=new TreeMap<Long,List<JsonNode>>();
        for(var k:bars)groups.computeIfAbsent(Math.floorDiv(k.path("t").asLong(),ms)*ms,x->new ArrayList<>()).add(k);
        groups.forEach((t,ks)->{
            if(ks.size()!=count)return;
            for(int i=0;i<count;i++)if(ks.get(i).path("t").asLong()!=t+i*sourceMs)return;
            var k=json.createObjectNode().put("t",t).put("ms",ms).put("o",ks.getFirst().path("o").asDouble()).put("c",ks.getLast().path("c").asDouble()).put("complete",true);
            k.put("h",ks.stream().mapToDouble(x->x.path("h").asDouble()).max().orElseThrow());k.put("l",ks.stream().mapToDouble(x->x.path("l").asDouble()).min().orElseThrow());k.put("v",ks.stream().mapToDouble(x->x.path("v").asDouble()).sum());out.add(k);
        });return out;
    }
}
