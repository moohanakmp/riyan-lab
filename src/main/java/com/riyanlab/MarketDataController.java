package com.riyanlab;

import jakarta.servlet.http.HttpServletRequest;
import org.springframework.http.*;
import org.springframework.web.bind.annotation.*;
import org.springframework.web.server.ResponseStatusException;
import java.net.URI;
import java.net.http.*;
import java.time.Duration;
import java.util.*;
import java.util.concurrent.*;

@RestController
@RequestMapping("/api/v1/market")
public class MarketDataController {
    private final AuthService auth;
    private final HttpClient client;
    private record Cached(String body,int status,long until) {}
    // Least-recently-used eviction (was: clear everything past 256 entries, which dropped every hot entry at once).
    private final Map<String,Cached> cache=Collections.synchronizedMap(new LinkedHashMap<>(300,0.75f,true){
        @Override protected boolean removeEldestEntry(Map.Entry<String,Cached> e){return size()>256;}
    });
    // Per-user budget for requests that miss the cache and reach the provider, so one account cannot
    // exhaust the shared Render IP's rate limit with distinct URLs.
    static final int USER_UPSTREAM_PER_MINUTE=180;
    private final Map<String,long[]> userBudget=new ConcurrentHashMap<>(); // user -> {windowStart, count}
    boolean underBudget(String user,long now){
        long[] b=userBudget.compute(user,(k,v)->v==null||now-v[0]>=60_000L?new long[]{now,0}:v);
        synchronized(b){return ++b[1]<=USER_UPSTREAM_PER_MINUTE;}
    }
    static final int MAX_UPSTREAM=6;
    static final long PERMIT_WAIT_MS=3000; // with the 8 s provider timeout this stays inside the browser's 12 s limit
    private final Semaphore permits=new Semaphore(MAX_UPSTREAM);
    private final Map<String,Long> providerCooldown=new ConcurrentHashMap<>();
    private final Object[] requestLocks=new Object[32];
    { Arrays.setAll(requestLocks,i->new Object()); }
    @org.springframework.beans.factory.annotation.Autowired
    public MarketDataController(AuthService auth){
        this(auth,HttpClient.newBuilder().connectTimeout(Duration.ofSeconds(4))
            .followRedirects(HttpClient.Redirect.NEVER).build());
    }
    MarketDataController(AuthService auth,HttpClient client){this.auth=auth;this.client=client;}
    // Fixed public instruments and paths only: this is not a general-purpose proxy.
    static URI allowed(String raw) {
        try {
            URI u=URI.create(raw.replace("[","%5B").replace("]","%5D").replace("\"","%22"));
            if(!"https".equals(u.getScheme())||u.getPort()!=-1||u.getUserInfo()!=null||u.getFragment()!=null)throw new IllegalArgumentException();
            if("api.gold-api.com".equals(u.getHost())&&Set.of("/price/XAU","/price/XAG").contains(u.getPath())&&u.getQuery()==null)return u;
            if("www.okx.com".equals(u.getHost())){
                // Spot index (gold/silver live price): exactly one fixed instrument, nothing else.
                if("/api/v5/market/index-tickers".equals(u.getPath())&&Set.of("instId=XAU-USD","instId=XAG-USD").contains(String.valueOf(u.getQuery())))return u;
                // Spot index candles (USD gold/silver, as on the broker chart) or the USDT perp candles.
                boolean index="/api/v5/market/index-candles".equals(u.getPath());
                if(!index&&!"/api/v5/market/candles".equals(u.getPath())||u.getQuery()==null)throw new IllegalArgumentException();
                Map<String,String> q=new HashMap<>();
                for(String item:u.getQuery().split("&")){
                    String[] kv=item.split("=",-1);
                    if(kv.length!=2||q.put(kv[0],kv[1])!=null)throw new IllegalArgumentException();
                }
                if(!Set.of("instId","bar","limit","after").containsAll(q.keySet())||
                   !Set.of(index?"XAU-USD":"XAU-USDT-SWAP",index?"XAG-USD":"XAG-USDT-SWAP").contains(q.get("instId"))||
                   !Set.of("1m","5m","15m","30m","1H","4H","1Dutc").contains(q.get("bar"))||
                   !(index?"100":"300").equals(q.get("limit")))throw new IllegalArgumentException();
                if(q.containsKey("after")){
                    long after=Long.parseLong(q.get("after"));
                    if(after<=0||after>System.currentTimeMillis()+60000)throw new IllegalArgumentException();
                }
                return u;
            }
            // National Bank of Ukraine open data: official daily rates for gold, silver and the dollar.
            if("bank.gov.ua".equals(u.getHost())){
                var m=java.util.regex.Pattern.compile("start=(\\d{8})&end=(\\d{8})&valcode=(xau|xag|usd)&sort=exchangedate&order=asc&json").matcher(String.valueOf(u.getQuery()));
                if(!"/NBU_Exchange/exchange_site".equals(u.getPath())||!m.matches())throw new IllegalArgumentException();
                var day=java.time.format.DateTimeFormatter.BASIC_ISO_DATE;
                long days=java.time.LocalDate.parse(m.group(2),day).toEpochDay()-java.time.LocalDate.parse(m.group(1),day).toEpochDay();
                if(days<0||days>5200)throw new IllegalArgumentException();
                return u;
            }
            if("query1.finance.yahoo.com".equals(u.getHost())){
                // Delayed futures reference history, never a broker/execution price feed.
                if(!Set.of("GC=F","SI=F","PL=F","PA=F","6E=F","6B=F","6J=F","6A=F","6C=F","6S=F","6N=F")
                    .stream().anyMatch(symbol->u.getPath().equals("/v8/finance/chart/"+symbol)))throw new IllegalArgumentException();
                Map<String,String> q=new HashMap<>();
                for(String item:u.getQuery().split("&")){
                    String[] kv=item.split("=",-1);
                    if(kv.length!=2||q.put(kv[0],kv[1])!=null)throw new IllegalArgumentException();
                }
                if(!q.keySet().equals(Set.of("interval","range")))throw new IllegalArgumentException();
                String range=Map.of("1m","5d","5m","1mo","15m","1mo","30m","1mo","60m","1y","1d","5y").get(q.get("interval"));
                // 25 years of daily bars: the past-years comparison on the AI tab (LongHistory caches it for hours).
                boolean longDaily="1d".equals(q.get("interval"))&&"25y".equals(q.get("range"))&&Set.of("/v8/finance/chart/GC=F","/v8/finance/chart/SI=F").contains(u.getPath());
                if(!longDaily&&(range==null||!range.equals(q.get("range"))))throw new IllegalArgumentException();
                return u;
            }
            if("api.exchange.coinbase.com".equals(u.getHost())){
                if(Set.of("/products/BTC-USD/ticker","/products/BTC-USD/stats").contains(u.getPath())&&u.getQuery()==null)return u;
                if(!"/products/BTC-USD/candles".equals(u.getPath())||u.getQuery()==null)throw new IllegalArgumentException();
                Map<String,String> q=new HashMap<>();
                for(String item:u.getQuery().split("&")){
                    String[] kv=item.split("=",-1);
                    if(kv.length!=2||q.put(kv[0],kv[1])!=null)throw new IllegalArgumentException();
                }
                if(!q.keySet().equals(Set.of("granularity","start","end")))throw new IllegalArgumentException();
                int seconds=Integer.parseInt(q.get("granularity"));
                if(!Set.of(60,300,900,3600,21600,86400).contains(seconds))throw new IllegalArgumentException();
                long start=java.time.Instant.parse(q.get("start")).toEpochMilli(),end=java.time.Instant.parse(q.get("end")).toEpochMilli();
                if(start<0||end<start||end-start>=300L*seconds*1000||end>System.currentTimeMillis()+60000)throw new IllegalArgumentException();
                return u;
            }
            boolean spot="api.binance.com".equals(u.getHost()),future="fapi.binance.com".equals(u.getHost());
            if(!spot&&!future)throw new IllegalArgumentException();
            if(spot&&"/api/v3/ticker/24hr".equals(u.getPath())&&"symbols=[\"BTCUSDT\"]".equals(u.getQuery()))return u;
            if(!(spot?"/api/v3/klines":"/fapi/v1/klines").equals(u.getPath()))throw new IllegalArgumentException();
            Map<String,String> q=new HashMap<>();
            for(String item:u.getQuery().split("&")){
                String[] kv=item.split("=",-1);
                if(kv.length!=2||q.put(kv[0],kv[1])!=null)throw new IllegalArgumentException();
            }
            if(!Set.of("symbol","interval","limit","endTime").containsAll(q.keySet())||
               !(spot?Set.of("BTCUSDT","PAXGUSDT"):Set.of("XAUUSDT","XAGUSDT")).contains(q.get("symbol"))||
               !Set.of("1m","5m","15m","30m","1h","4h","1d","1w","1M").contains(q.get("interval")))throw new IllegalArgumentException();
            int limit=Integer.parseInt(q.get("limit"));
            if(limit<1||limit>(spot?1000:1500))throw new IllegalArgumentException();
            if(q.containsKey("endTime")){
                long end=Long.parseLong(q.get("endTime"));
                if(end<0||end>System.currentTimeMillis()+60000)throw new IllegalArgumentException();
            }
            return u;
        }catch(RuntimeException e){throw new ResponseStatusException(HttpStatus.BAD_REQUEST,"Unsupported public market request");}
    }
    @GetMapping("/data")
    ResponseEntity<String> data(@RequestParam String url,HttpServletRequest request) {
        var identity=auth.require(request,false);
        URI uri=allowed(url);
        long now=System.currentTimeMillis();
        Cached saved=cache.get(uri.toString());
        if(saved!=null&&saved.until>now)return response(saved);
        if(!underBudget(identity.username(),now))
            throw new ResponseStatusException(HttpStatus.TOO_MANY_REQUESTS,"Too many market requests; retry in a minute");
        if(userBudget.size()>1000)userBudget.entrySet().removeIf(e->now-e.getValue()[0]>=60_000L);
        return publicData(url);
    }
    // Fixed allowlist and shared provider cooldowns also apply to the background scanner.
    ResponseEntity<String> publicData(String url) {
        URI uri=allowed(url);
        // Bounded striped locks coalesce identical requests across tabs and users.
        synchronized(requestLocks[Math.floorMod(uri.toString().hashCode(),requestLocks.length)]) {
            return load(uri);
        }
    }
    private ResponseEntity<String> load(URI uri) {
        long now=System.currentTimeMillis();
        Cached saved=cache.get(uri.toString());
        if(saved!=null&&saved.until>now)return response(saved);
        if(providerCooldown.getOrDefault(uri.getHost(),0L)>now)
            return response(new Cached("{\"error\":\"Market provider rate limited; retry after cooldown\",\"upstreamStatus\":429}",503,0));
        // Opening the app asks for many feeds at once. Queue briefly instead of failing the ones past the limit.
        try{if(!permits.tryAcquire(PERMIT_WAIT_MS,java.util.concurrent.TimeUnit.MILLISECONDS))throw new ResponseStatusException(HttpStatus.SERVICE_UNAVAILABLE,"Market feed busy");}
        catch(InterruptedException e){Thread.currentThread().interrupt();throw new ResponseStatusException(HttpStatus.SERVICE_UNAVAILABLE,"Market request interrupted");}
        try{
            var upstream=client.send(java.net.http.HttpRequest.newBuilder(uri).header("User-Agent","RiyanLab/1.0 public-market-data").timeout(Duration.ofSeconds(8)).GET().build(),HttpResponse.BodyHandlers.ofString());
            int status=upstream.statusCode();
            if(status==429)providerCooldown.merge(uri.getHost(),System.currentTimeMillis()+retryDelay(upstream.headers()),Math::max);
            // Preserve bans/rate limits as unavailable. Never switch hosts to bypass them.
            long ttl=status==200?(uri.getHost().equals("www.okx.com")&&uri.getQuery().contains("after=")?3600000:uri.getPath().contains("/chart/")?60000:(uri.getPath().contains("klines")||uri.getPath().endsWith("/candles"))?30000:uri.getPath().endsWith("/stats")?60000:3000):errorTtl(status);
            String body=status==200?upstream.body():"{\"error\":\"Market provider unavailable\",\"upstreamStatus\":"+status+"}";
            if(body.length()>2_000_000)throw new IllegalStateException("Oversized market response");
            Cached result=new Cached(body,status==200?200:503,now+ttl);
            cache.put(uri.toString(),result);
            return response(result);
        }catch(InterruptedException e){Thread.currentThread().interrupt();throw new ResponseStatusException(HttpStatus.SERVICE_UNAVAILABLE,"Market request interrupted");}
        catch(Exception e){throw new ResponseStatusException(HttpStatus.SERVICE_UNAVAILABLE,"Market feed timed out or unavailable");}
        finally{permits.release();}
    }
    /** A single 5xx is usually over in seconds and quotes expire after 30 s, so retry soon. Rate limits and refusals wait a minute. */
    static long errorTtl(int status){return status>=500?5000:60000;}
    static long retryDelay(java.net.http.HttpHeaders headers) {
        String value=headers.firstValue("Retry-After").orElse("");
        try { return Math.max(60000,Math.min(3600000,Math.multiplyExact(Long.parseLong(value),1000))); }
        catch(RuntimeException ignored) {
            try {
                long delay=java.time.ZonedDateTime.parse(value,java.time.format.DateTimeFormatter.RFC_1123_DATE_TIME)
                    .toInstant().toEpochMilli()-System.currentTimeMillis();
                return Math.max(60000,Math.min(3600000,delay));
            }catch(RuntimeException invalid){return 60000;}
        }
    }
    private ResponseEntity<String> response(Cached value){
        return ResponseEntity.status(value.status).cacheControl(CacheControl.noStore())
            .contentType(MediaType.APPLICATION_JSON).body(value.body);
    }
}
