package com.riyanlab;

import com.fasterxml.jackson.databind.*;
import com.fasterxml.jackson.databind.node.*;
import org.springframework.http.HttpStatus;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.scheduling.annotation.Scheduled;
import org.springframework.stereotype.Service;
import org.springframework.web.server.ResponseStatusException;
import java.nio.file.*;
import java.time.*;
import java.time.temporal.TemporalAdjusters;
import java.util.*;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicBoolean;

/**
 * ATLAS learning. Two jobs, both paper and analysis only:
 *
 * 1. Weekly review (once per IST week, on Saturday or the first time the server is awake after it):
 *    replays the week's closed 15m bars through the unchanged engine, joins the real paper trades,
 *    finds which situations won or lost and which blocked setups would have worked, and stores
 *    suggested rule changes with their evidence. Suggestions do nothing until an admin approves
 *    each one in the Agents tab. Approved lessons are read by the browser and server engines
 *    (activeLessons) and only apply to their own asset.
 * 2. Trader calls (every 5 minutes): a trader-style read per asset with bias, reasons, what cancels
 *    it, and entry/SL/targets when a setup qualifies.
 *
 * Neither job places, closes or changes a trade or a broker order. The strategy code runs in the
 * same secret-free Node sandbox as the background scanner (background/weekly-review.cjs).
 */
@Service
public class AtlasLearning {
    static final ZoneId IST=ZoneId.of("Asia/Kolkata");
    static final Set<String> RULES=Set.of("skipSession","requireAligned","maxExt","adxMin","maxVolx","minScore","newsBuffer");
    private final JdbcTemplate jdbc;private final ObjectMapper json;private final BackgroundScanner scanner;private final LeadAgent lead;private final BackgroundFeeds feeds;
    @org.springframework.beans.factory.annotation.Value("${app.background.node:node}") private String node="node";
    private final AtomicBoolean busy=new AtomicBoolean();
    private volatile JsonNode calls;private volatile long callsAt=0,reviewTriedAt=0,manualRunAt=0;private volatile String lastError="";
    public AtlasLearning(JdbcTemplate jdbc,ObjectMapper json,BackgroundScanner scanner,LeadAgent lead,BackgroundFeeds feeds){this.jdbc=jdbc;this.json=json;this.scanner=scanner;this.lead=lead;this.feeds=feeds;}

    /** The Saturday (IST) that starts the review week containing this moment. */
    static LocalDate weekOf(Instant at){return at.atZone(IST).toLocalDate().with(TemporalAdjusters.previousOrSame(DayOfWeek.SATURDAY));}

    @Scheduled(initialDelayString="${app.learning.initial-delay:90000}",fixedDelayString="${app.learning.interval:60000}")
    public void cycle(){
        if(!busy.compareAndSet(false,true))return;
        try{
            Instant now=Instant.now();
            if(now.toEpochMilli()-callsAt>=5*60_000L)refreshCalls(now);
            // Retry a failed review at most every 15 minutes.
            if(now.toEpochMilli()-reviewTriedAt>=15*60_000L&&!reviewed(weekOf(now))){reviewTriedAt=now.toEpochMilli();runReview(now);}
        }catch(Exception e){lastError=e.getClass().getSimpleName()+": "+Objects.toString(e.getMessage(),"failed");System.err.println("ATLAS learning failed: "+lastError);}
        finally{busy.set(false);}
    }
    private boolean reviewed(LocalDate week){return Boolean.TRUE.equals(jdbc.queryForObject("SELECT EXISTS(SELECT 1 FROM agent_weekly_reviews WHERE week=?)",Boolean.class,week));}

    /** Admin "Run review now". Same review as Saturday's; earlier decisions on the same suggestions are kept. */
    public Map<String,Object> runNow(AuthService.Identity admin){
        long t=System.currentTimeMillis();
        if(t-manualRunAt<5*60_000L)throw new ResponseStatusException(HttpStatus.TOO_MANY_REQUESTS,"Review ran less than 5 minutes ago");
        if(!busy.compareAndSet(false,true))throw new ResponseStatusException(HttpStatus.CONFLICT,"ATLAS is busy; try again in a minute");
        try{manualRunAt=t;var n=runReview(Instant.now());refreshCalls(Instant.now());return Map.of("ok",true,"suggestions",n,"week",weekOf(Instant.now()).toString());}
        catch(ResponseStatusException e){throw e;}
        catch(Exception e){lastError=e.getClass().getSimpleName()+": "+Objects.toString(e.getMessage(),"failed");throw new ResponseStatusException(HttpStatus.SERVICE_UNAVAILABLE,"Review failed: "+LeadAgent.clip(lastError,160));}
        finally{busy.set(false);}
    }

    int runReview(Instant now)throws Exception{
        var snap=lead.marketSnapshot(now);
        if(snap==null||!hasBars(snap))throw new IllegalStateException("No market candles yet");
        var input=json.createObjectNode().put("mode","review").put("now",now.toEpochMilli()).put("from",now.toEpochMilli()-7*86400_000L);
        input.set("feeds",feedsOnly(snap));input.set("events",events());input.set("trades",trades());input.set("lessons",activeLessons(jdbc,json));
        var out=runNode(input,90);
        LocalDate week=weekOf(now);
        jdbc.update("""
            INSERT INTO agent_weekly_reviews(week,window_from,window_to,review) VALUES(?,to_timestamp(?/1000.0),to_timestamp(?/1000.0),?::jsonb)
            ON CONFLICT(week) DO UPDATE SET window_from=EXCLUDED.window_from,window_to=EXCLUDED.window_to,review=EXCLUDED.review,updated_at=now()
            """,week,out.path("from").asLong(),out.path("to").asLong(),compact(out).toString());
        // Suggestions from earlier weeks that nobody decided are replaced by this week's evidence.
        jdbc.update("UPDATE agent_lessons SET status='EXPIRED',decided_at=now(),decided_by='ATLAS' WHERE status='SUGGESTED' AND week<?",week);
        int n=0;
        for(var s:out.path("suggestions")){
            String rule=s.path("rule").asText();if(!RULES.contains(rule))continue;
            n+=jdbc.update("""
                INSERT INTO agent_lessons(week,symbol,rule,value,kind,title,evidence,stats) VALUES(?,?,?,?,?,?,?,?::jsonb)
                ON CONFLICT(week,symbol,rule,value) DO UPDATE SET evidence=EXCLUDED.evidence,stats=EXCLUDED.stats WHERE agent_lessons.status='SUGGESTED'
                """,week,s.path("sym").asText(),rule,LeadAgent.clip(s.path("value").asText(),40),"loosen".equals(s.path("kind").asText())?"loosen":"tighten",
                LeadAgent.clip(s.path("title").asText(),200),LeadAgent.clip(s.path("evidence").asText(),600),s.path("stats").toString());
        }
        lastError="";
        return n;
    }
    void refreshCalls(Instant now){
        try{
            var snap=lead.marketSnapshot(now);
            if(snap==null||!hasBars(snap)){lastError="No market candles for trader calls yet";return;}
            var input=json.createObjectNode().put("mode","calls").put("now",now.toEpochMilli());
            input.set("feeds",feedsOnly(snap));input.set("events",events());input.set("lessons",activeLessons(jdbc,json));
            calls=runNode(input,30);callsAt=now.toEpochMilli();
        }catch(Exception e){lastError="Trader calls: "+e.getClass().getSimpleName()+": "+Objects.toString(e.getMessage(),"failed");callsAt=now.toEpochMilli()-4*60_000L;}
    }
    private static boolean hasBars(JsonNode snap){for(var sym:LeadAgent.SYMS)if(snap.path(sym).path("bars").path("15m").size()>=60)return true;return false;}
    /** Candles and quote only: the sandbox never gets errors, sources or anything else from the snapshot. */
    private ObjectNode feedsOnly(JsonNode snap){
        var out=json.createObjectNode();
        for(var sym:LeadAgent.SYMS){var i=snap.path(sym);var o=out.putObject(sym);var b=o.putObject("bars");
            for(String tf:List.of("15m","1h","4h"))if(i.path("bars").path(tf).isArray())b.set(tf,i.path("bars").path(tf));
            if(i.has("price"))o.put("price",i.path("price").asDouble());}
        return out;
    }
    /** High-impact USD events from the saved weekly schedule. */
    private ArrayNode events(){
        var out=json.createArrayNode();var cal=feeds.calendarStatus();Object c=cal.get("calendar");if(c==null)c=cal.get("displayCalendar");
        if(c instanceof JsonNode arr)for(var ev:arr){
            try{if(!"High".equals(ev.path("impact").asText())||!Set.of("USD","All").contains(ev.path("country").asText()))continue;
                out.addObject().put("ts",Instant.parse(ev.path("date").asText()).toEpochMilli()).put("title",LeadAgent.clip(ev.path("title").asText(),90));}
            catch(RuntimeException ignored){/* skip malformed event */}
        }
        return out;
    }
    /** Closed paper trades of every account from the last 8 days (sandbox dedupes repeats across accounts). */
    ArrayNode trades(){
        var out=json.createArrayNode();
        var rows=jdbc.query("""
            SELECT 'Auto' AS kind,payload::text FROM auto_signals WHERE updated_at>now()-interval '8 days' AND status<>'OPEN'
            UNION ALL SELECT 'Low Profit',payload::text FROM low_profit_signals WHERE updated_at>now()-interval '8 days' AND status<>'OPEN'
            """,(r,n)->new String[]{r.getString(1),r.getString(2)});
        for(var row:rows){
            try{
                var r=json.readTree(row[1]);
                String st=r.has("outcome")?r.path("outcome").asText():r.path("status").asText();if("OPEN".equals(st)||r.path("manual").asBoolean())continue;
                double pnl=r.has("pnlUsd")?r.path("pnlUsd").asDouble(Double.NaN):r.path("pnl").asDouble(Double.NaN);if(!Double.isFinite(pnl))continue;
                long ts=r.path("ts").asLong(r.path("t").asLong());if(ts<=0)continue;
                var o=out.addObject().put("kind",row[0]).put("sym",r.path("sym").asText()).put("dir",r.path("dir").asText()).put("ts",ts).put("pnl",pnl);
                if(r.path("smartScore").isNumber())o.put("score",r.path("smartScore").asInt());
                if(r.path("why").has("led4h"))o.put("led4h",r.path("why").path("led4h").asBoolean());
            }catch(Exception ignored){/* unreadable record is not counted */}
        }
        return out;
    }
    private JsonNode runNode(ObjectNode input,int seconds)throws Exception{
        Path dir=scanner.runtime();Path output=Files.createTempFile(dir,"atlas-",".json"),error=Files.createTempFile(dir,"atlas-",".log");Process process=null;
        try{
            var pb=new ProcessBuilder(node,"--max-old-space-size=96",dir.resolve("background/weekly-review.cjs").toString()).redirectOutput(output.toFile()).redirectError(error.toFile());
            var env=pb.environment();String path=env.get("PATH");env.clear();if(path!=null)env.put("PATH",path);
            process=pb.start();
            try(var stdin=process.getOutputStream()){stdin.write(json.writeValueAsBytes(input));}
            if(!process.waitFor(seconds,TimeUnit.SECONDS)){process.destroyForcibly();throw new IllegalStateException("ATLAS review timed out");}
            if(process.exitValue()!=0)throw new IllegalStateException("ATLAS review failed: "+LeadAgent.clip(Files.readString(error),200));
            if(Files.size(output)>3_000_000)throw new IllegalStateException("Oversized ATLAS result");
            return json.readTree(Files.readString(output));
        }finally{if(process!=null&&process.isAlive())process.destroyForcibly();Files.deleteIfExists(output);Files.deleteIfExists(error);}
    }
    /** What the Agents tab shows: per-asset lines, notes and the asset stats; trade rows stay out. */
    private ObjectNode compact(JsonNode out){
        var r=json.createObjectNode().put("from",out.path("from").asLong()).put("to",out.path("to").asLong());
        r.set("notes",out.path("notes"));r.set("suggestions",out.path("suggestions"));
        var assets=r.putObject("assets");
        out.path("assets").fields().forEachRemaining(e->{var a=assets.putObject(e.getKey());var s=e.getValue();
            for(String k:List.of("name","note","summary","missed","dims","lowProfit","lessonCheck","lines","actual","replayed"))if(s.has(k))a.set(k,s.get(k));});
        return r;
    }

    // ── Approved lessons, merged per asset, for the engines ──────────────────────────
    /** {XAUUSD:{skipSessions:[..],requireAligned:true,maxExt:1.0,...},...} from APPROVED rows; later approvals win. */
    static ObjectNode activeLessons(JdbcTemplate jdbc,ObjectMapper json){
        var rows=jdbc.queryForList("SELECT id,symbol,rule,value FROM agent_lessons WHERE status='APPROVED' ORDER BY decided_at,id");
        return merge(rows,json);
    }
    static ObjectNode merge(List<Map<String,Object>> rows,ObjectMapper json){
        var out=json.createObjectNode();
        for(var row:rows){
            String sym=(String)row.get("symbol"),rule=(String)row.get("rule"),value=(String)row.get("value");
            if(!LeadAgent.SYMS.contains(sym)||!RULES.contains(rule))continue;
            var l=out.has(sym)?(ObjectNode)out.get(sym):out.putObject(sym);
            (l.has("ids")?(ArrayNode)l.get("ids"):l.putArray("ids")).add(((Number)row.get("id")).longValue());
            switch(rule){
                case "skipSession"->{var a=l.has("skipSessions")?(ArrayNode)l.get("skipSessions"):l.putArray("skipSessions");boolean has=false;for(var x:a)if(x.asText().equals(value))has=true;if(!has)a.add(value);}
                case "requireAligned"->l.put("requireAligned",true);
                default->{try{l.put(rule,Double.parseDouble(value));}catch(NumberFormatException ignored){/* invalid number is ignored */}}
            }
        }
        return out;
    }

    public JsonNode active(){return activeLessons(jdbc,json);}
    public void decide(AuthService.Identity admin,long id,String decision){
        String to=switch(Objects.toString(decision,"").toUpperCase(Locale.ROOT)){case "APPROVE"->"APPROVED";case "REJECT"->"REJECTED";case "RETIRE"->"RETIRED";default->throw new ResponseStatusException(HttpStatus.BAD_REQUEST,"Unknown decision");};
        String from="RETIRED".equals(to)?"APPROVED":"SUGGESTED";
        var before=jdbc.queryForList("SELECT symbol,rule,value,status FROM agent_lessons WHERE id=?",id);
        if(before.isEmpty())throw new ResponseStatusException(HttpStatus.NOT_FOUND);
        if(jdbc.update("UPDATE agent_lessons SET status=?,decided_at=now(),decided_by=? WHERE id=? AND status=?",to,admin.username(),id,from)==0)
            throw new ResponseStatusException(HttpStatus.CONFLICT,"Lesson is "+before.getFirst().get("status")+", not "+from);
        var old=json.valueToTree(before.getFirst());var now=((ObjectNode)old.deepCopy()).put("status",to);
        jdbc.update("INSERT INTO audit_events(record_type,source_id,action,actor,old_payload,new_payload) VALUES('agent-lesson',?,?,?,?::jsonb,?::jsonb)",Long.toString(id),to,admin.username(),old.toString(),now.toString());
        callsAt=0; // next cycle redraws the trader calls with the new rule
    }

    public Map<String,Object> view(AuthService.Identity user){
        var out=new LinkedHashMap<String,Object>();
        out.put("canDecide","admin".equals(user.role()));out.put("schedule","Every Saturday (IST), or the first time the server is awake after it");
        out.put("lastError",lastError);
        out.put("calls",calls);
        var rv=jdbc.queryForList("SELECT week::text AS week,review::text AS review,extract(epoch FROM updated_at)*1000 AS at FROM agent_weekly_reviews ORDER BY week DESC LIMIT 1");
        if(!rv.isEmpty()){
            try{out.put("review",json.readTree((String)rv.getFirst().get("review")));}catch(Exception ignored){/* unreadable review */}
            out.put("week",rv.getFirst().get("week"));out.put("reviewedAt",((Number)rv.getFirst().get("at")).longValue());
        }
        out.put("lessons",jdbc.queryForList("""
            SELECT id,week::text AS week,symbol,rule,value,kind,title,evidence,status,decided_by AS "decidedBy",
              extract(epoch FROM created_at)*1000 AS "createdAt",extract(epoch FROM decided_at)*1000 AS "decidedAt"
            FROM agent_lessons
            WHERE status IN ('SUGGESTED','APPROVED') OR decided_at>now()-interval '21 days'
            ORDER BY CASE status WHEN 'SUGGESTED' THEN 0 WHEN 'APPROVED' THEN 1 ELSE 2 END,id DESC LIMIT 40
            """));
        out.put("active",activeLessons(jdbc,json));
        out.put("note","Suggestions change nothing until an admin approves them. Paper trading only; past paper results do not predict future results.");
        return out;
    }
}
