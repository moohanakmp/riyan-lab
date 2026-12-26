package com.riyanlab;

import com.fasterxml.jackson.databind.*;
import com.fasterxml.jackson.databind.node.*;
import jakarta.servlet.http.HttpServletRequest;
import org.slf4j.*;
import org.springframework.beans.factory.annotation.Value;
import org.springframework.boot.context.event.ApplicationReadyEvent;
import org.springframework.context.event.EventListener;
import org.springframework.http.HttpStatus;
import org.springframework.web.bind.annotation.*;
import org.springframework.web.server.ResponseStatusException;
import java.time.*;
import java.time.format.DateTimeFormatter;
import java.util.*;
import java.util.function.LongSupplier;

/**
 * Many years of completed daily bars for the AI tab's past-years comparison. Kept in memory only
 * (no database traffic). Gold and silver come from the National Bank of Ukraine's open data: its
 * official metal rates divided by its official dollar rate, one value a day. COMEX futures from Yahoo
 * are the backup, because Yahoo often refuses shared cloud addresses. Both are used for percentage
 * moves, never as a quote. Bitcoin is Coinbase BTC-USD. Missing days are left out, never filled in.
 */
@RestController
@RequestMapping("/api/v1/market")
public class LongHistory {
    private static final Logger log=LoggerFactory.getLogger(LongHistory.class);
    static final long FRESH_MS=6*3_600_000L,RETRY_MS=60_000L,DAY=86_400_000L;
    // First full day of BTC-USD on Coinbase Exchange.
    static final long BTC_START=LocalDate.of(2015,7,20).toEpochDay();
    static final LocalDate NBU_START=LocalDate.of(2001,1,1);
    private static final ZoneId KYIV=ZoneId.of("Europe/Kyiv");
    private static final ZoneId NEW_YORK=ZoneId.of("America/New_York");
    private static final DateTimeFormatter BASIC=DateTimeFormatter.BASIC_ISO_DATE,DOTTED=DateTimeFormatter.ofPattern("dd.MM.yyyy");
    record Bar(long day,double o,double h,double l,double c){}
    private static final class Series{
        NavigableMap<Long,Bar> bars=new TreeMap<>();
        final NavigableMap<Long,Bar> pages=new TreeMap<>(); // Bitcoin pages read so far, kept if a later page fails
        long loadedAt,retryAt;
        String source="";
        boolean futures,closesOnly;
    }
    private final AuthService auth;
    private final MarketDataController market;
    private final ObjectMapper json;
    private final Map<String,Series> store=Map.of("XAUUSD",new Series(),"XAGUSD",new Series(),"BTCUSD",new Series());
    private final Map<String,NavigableMap<Long,Double>> officialRates=new HashMap<>(); // guarded by itself
    LongSupplier clock=System::currentTimeMillis; // injectable for tests
    private final boolean preload;
    public LongHistory(AuthService auth,MarketDataController market,ObjectMapper json,@Value("${app.background.enabled:true}") boolean preload){this.auth=auth;this.market=market;this.json=json;this.preload=preload;}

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
                    if(symbol.equals("BTCUSD")){s.bars=coinbase(s.pages,now);s.source="Coinbase BTC-USD daily";}
                    else metal(symbol,s,now);
                    s.loadedAt=now;
                    log.info("Long daily history for {} ready: {} days from {}",symbol,s.bars.size(),s.source);
                }catch(Exception e){
                    // Keep the last good copy; it is served as stale below.
                    s.retryAt=now+RETRY_MS;
                    log.warn("Long daily history for {} failed: {}",symbol,e.getMessage());
                }
            }
            if(s.bars.isEmpty())throw new ResponseStatusException(HttpStatus.SERVICE_UNAVAILABLE,"Long daily history is unavailable; try again in a minute");
            ObjectNode out=json.createObjectNode().put("symbol",symbol)
                .put("source",s.source).put("futures",s.futures).put("closesOnly",s.closesOnly)
                .put("loadedAt",s.loadedAt).put("stale",now-s.loadedAt>=FRESH_MS);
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
    /** Loads the histories once after start, so the first Analyse is quick and a refusal shows in the log. */
    @EventListener(ApplicationReadyEvent.class)
    void preload(){
        if(!preload)return;
        Thread t=new Thread(()->{
            for(int attempt=0;attempt<6;attempt++){
                boolean all=true;
                for(String symbol:List.of("XAUUSD","XAGUSD","BTCUSD"))try{history(symbol);}catch(RuntimeException e){all=false;}
                if(all)return;
                try{Thread.sleep(Math.min(10,1L<<attempt)*RETRY_MS);}catch(InterruptedException e){return;}
            }
        },"long-history-preload");
        t.setDaemon(true);t.start();
    }
    private void metal(String symbol,Series s,long now)throws Exception{
        String name=symbol.equals("XAUUSD")?"gold":"silver";
        try{
            s.bars=official(symbol.equals("XAUUSD")?"xau":"xag",now);
            s.source="National Bank of Ukraine official "+name+" rate in dollars";s.futures=false;s.closesOnly=true;
        }catch(Exception e){
            if(!s.bars.isEmpty()&&!s.futures)throw e; // keep the good copy rather than switch source
            log.warn("Official {} rates failed, trying futures: {}",name,e.getMessage());
            s.bars=yahoo(symbol,now);
            s.source="COMEX "+name+" futures daily (Yahoo)";s.futures=true;s.closesOnly=false;
        }
    }
    private NavigableMap<Long,Bar> official(String metal,long now)throws Exception{
        synchronized(officialRates){
            var price=rates(metal,now);
            return dollarPrices(price,rates("usd",now),Instant.ofEpochMilli(now).atZone(KYIV).toLocalDate().toEpochDay());
        }
    }
    private NavigableMap<Long,Double> rates(String code,long now)throws Exception{
        var out=officialRates.computeIfAbsent(code,k->new TreeMap<>());
        LocalDate today=Instant.ofEpochMilli(now).atZone(KYIV).toLocalDate();
        LocalDate from=out.isEmpty()?NBU_START:LocalDate.ofEpochDay(out.lastKey()-7);
        while(!from.isAfter(today)){
            LocalDate to=from.plusYears(13);if(to.isAfter(today))to=today;
            JsonNode rows=fetch("https://bank.gov.ua/NBU_Exchange/exchange_site?start="+from.format(BASIC)+"&end="+to.format(BASIC)+"&valcode="+code+"&sort=exchangedate&order=asc&json");
            if(!rows.isArray()||rows.isEmpty())throw new IllegalArgumentException("no official "+code+" rates");
            for(JsonNode r:rows){
                double rate=r.path("rate").asDouble()/r.path("units").asDouble(1);
                if(!code.equalsIgnoreCase(r.path("cc").asText())||!(rate>0)||!Double.isFinite(rate))throw new IllegalArgumentException("malformed official rate");
                out.put(LocalDate.parse(r.path("exchangedate").asText(),DOTTED).toEpochDay(),rate);
            }
            from=to.plusDays(1);
            Thread.sleep(300);
        }
        return out;
    }
    /** A rate valid on a weekday was set on the weekday before it, so that is the day it belongs to. */
    static NavigableMap<Long,Bar> dollarPrices(NavigableMap<Long,Double> metal,NavigableMap<Long,Double> usd,long today){
        var days=new ArrayList<Long>();var prices=new ArrayList<Double>();
        for(var e:metal.entrySet()){
            int weekday=LocalDate.ofEpochDay(e.getKey()).getDayOfWeek().getValue();Double dollar=usd.get(e.getKey());
            long set=e.getKey()-(weekday==1?3:1);
            if(weekday>5||dollar==null||set>=today)continue;
            days.add(set);prices.add(e.getValue()/dollar);
        }
        var out=new TreeMap<Long,Bar>();
        for(int i=0;i<days.size();i++){
            double p=prices.get(i);
            // A one-day jump that is undone the next day is a rate mismatch (hryvnia devaluation, July 2022), not a price.
            if(i>0&&i<days.size()-1){double a=p/prices.get(i-1)-1,b=p/prices.get(i+1)-1;if(a*b>0&&Math.min(Math.abs(a),Math.abs(b))>.15)continue;}
            out.put(days.get(i),new Bar(days.get(i),p,p,p,p));
        }
        if(out.size()<1000)throw new IllegalArgumentException("only "+out.size()+" usable daily rates");
        return out;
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
