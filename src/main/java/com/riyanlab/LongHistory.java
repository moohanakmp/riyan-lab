package com.riyanlab;

import com.fasterxml.jackson.databind.*;
import com.fasterxml.jackson.databind.node.*;
import jakarta.servlet.http.HttpServletRequest;
import org.slf4j.*;
import org.springframework.http.HttpStatus;
import org.springframework.web.bind.annotation.*;
import org.springframework.web.server.ResponseStatusException;
import java.time.*;
import java.util.*;
import java.util.function.LongSupplier;

/**
 * Many years of completed daily bars for the AI tab's past-years comparison. Kept in memory only
 * (no database traffic). Gold and silver are COMEX continuous futures, used for percentage moves,
 * never as a quote; Bitcoin is Coinbase BTC-USD. Missing days are left out, never filled in.
 */
@RestController
@RequestMapping("/api/v1/market")
public class LongHistory {
    private static final Logger log=LoggerFactory.getLogger(LongHistory.class);
    static final long FRESH_MS=6*3_600_000L,RETRY_MS=60_000L,DAY=86_400_000L;
    // First full day of BTC-USD on Coinbase Exchange.
    static final long BTC_START=LocalDate.of(2015,7,20).toEpochDay();
    private static final ZoneId NEW_YORK=ZoneId.of("America/New_York");
    record Bar(long day,double o,double h,double l,double c){}
    private static final class Series{
        NavigableMap<Long,Bar> bars=new TreeMap<>();
        final NavigableMap<Long,Bar> pages=new TreeMap<>(); // Bitcoin pages read so far, kept if a later page fails
        long loadedAt,retryAt;
    }
    private final AuthService auth;
    private final MarketDataController market;
    private final ObjectMapper json;
    private final Map<String,Series> store=Map.of("XAUUSD",new Series(),"XAGUSD",new Series(),"BTCUSD",new Series());
    LongSupplier clock=System::currentTimeMillis; // injectable for tests
    public LongHistory(AuthService auth,MarketDataController market,ObjectMapper json){this.auth=auth;this.market=market;this.json=json;}

    @GetMapping("/history/daily")
    public ObjectNode daily(@RequestParam String symbol,HttpServletRequest req){
        auth.require(req,false);
        return history(symbol);
    }
    ObjectNode history(String symbol){
        Series s=store.get(symbol);
        if(s==null)throw new ResponseStatusException(HttpStatus.BAD_REQUEST,"Unsupported history symbol");
        synchronized(s){
            long now=clock.getAsLong();
            if(now-s.loadedAt>=FRESH_MS&&now>=s.retryAt){
                try{
                    s.bars=symbol.equals("BTCUSD")?coinbase(s.pages,now):yahoo(symbol,now);
                    s.loadedAt=now;
                }catch(Exception e){
                    // Keep the last good copy; it is served as stale below.
                    s.retryAt=now+RETRY_MS;
                    log.warn("Long daily history for {} failed: {}",symbol,e.getMessage());
                }
            }
            if(s.bars.isEmpty())throw new ResponseStatusException(HttpStatus.SERVICE_UNAVAILABLE,"Long daily history is unavailable; try again in a minute");
            boolean btc=symbol.equals("BTCUSD");
            ObjectNode out=json.createObjectNode().put("symbol",symbol)
                .put("source",btc?"Coinbase BTC-USD daily":"COMEX "+(symbol.equals("XAUUSD")?"gold":"silver")+" futures daily (Yahoo)")
                .put("futures",!btc).put("loadedAt",s.loadedAt).put("stale",now-s.loadedAt>=FRESH_MS);
            ArrayNode rows=out.putArray("bars"); // [epoch day, open, high, low, close]
            for(Bar b:s.bars.values())rows.addArray().add(b.day).add(b.o).add(b.h).add(b.l).add(b.c);
            return out;
        }
    }
    private JsonNode fetch(String url)throws Exception{
        var response=market.publicData(url);
        if(!response.getStatusCode().is2xxSuccessful())throw new IllegalStateException("provider answered "+response.getBody());
        return json.readTree(response.getBody());
    }
    private NavigableMap<Long,Bar> yahoo(String symbol,long now)throws Exception{
        return parseYahoo(fetch("https://query1.finance.yahoo.com/v8/finance/chart/"+(symbol.equals("XAUUSD")?"GC=F":"SI=F")+"?interval=1d&range=25y"),now);
    }
    static NavigableMap<Long,Bar> parseYahoo(JsonNode root,long now){
        JsonNode result=root.path("chart").path("result").path(0),times=result.path("timestamp"),q=result.path("indicators").path("quote").path(0);
        // Yahoo silently switches long ranges to monthly bars.
        if(!"1d".equals(result.path("meta").path("dataGranularity").asText()))throw new IllegalArgumentException("not daily bars");
        long today=Instant.ofEpochMilli(now).atZone(NEW_YORK).toLocalDate().toEpochDay();
        var out=new TreeMap<Long,Bar>();
        for(int i=0;i<times.size();i++){
            // The exchange's own calendar day, so summer bars do not land a day early.
            long day=Instant.ofEpochSecond(times.get(i).asLong()).atZone(NEW_YORK).toLocalDate().toEpochDay();
            if(day>=today)continue; // still forming
            add(out,day,q.path("open").path(i),q.path("high").path(i),q.path("low").path(i),q.path("close").path(i));
        }
        if(out.size()<1000)throw new IllegalArgumentException("only "+out.size()+" usable daily bars");
        return out;
    }
    private NavigableMap<Long,Bar> coinbase(NavigableMap<Long,Bar> out,long now)throws Exception{
        // Pages are read in order, so a retry or refresh continues from the newest day already held.
        long today=now/DAY,from=out.isEmpty()?BTC_START:Math.max(BTC_START,out.lastKey()-2);
        for(;from<today;from+=300){
            long to=Math.min(today,from+300);
            JsonNode rows=fetch("https://api.exchange.coinbase.com/products/BTC-USD/candles?granularity=86400&start="
                +Instant.ofEpochSecond(from*86400)+"&end="+Instant.ofEpochSecond(to*86400-1));
            if(!rows.isArray())throw new IllegalArgumentException("malformed Coinbase history");
            // Coinbase rows are [time, low, high, open, close, volume].
            for(JsonNode r:rows){long day=r.path(0).asLong()/86400;if(day>=from&&day<to)add(out,day,r.path(3),r.path(2),r.path(1),r.path(4));}
            Thread.sleep(120); // public limit is 10 requests a second
        }
        if(out.size()<1000)throw new IllegalArgumentException("only "+out.size()+" usable daily bars");
        return new TreeMap<>(out);
    }
    /** Drops empty rows. Old futures rows can have a close outside high/low: widen the range to include it. */
    private static void add(NavigableMap<Long,Bar> out,long day,JsonNode o,JsonNode h,JsonNode l,JsonNode c){
        if(!o.isNumber()||!h.isNumber()||!l.isNumber()||!c.isNumber())return;
        double open=o.asDouble(),close=c.asDouble();
        double high=Math.max(h.asDouble(),Math.max(open,close)),low=Math.min(l.asDouble(),Math.min(open,close));
        if(!(low>0)||!Double.isFinite(high))return;
        out.put(day,new Bar(day,open,high,low,close));
    }
}
