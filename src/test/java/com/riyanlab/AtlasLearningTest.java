package com.riyanlab;

import com.fasterxml.jackson.databind.ObjectMapper;
import org.junit.jupiter.api.Test;
import java.time.*;
import java.util.*;
import static org.junit.jupiter.api.Assertions.*;

class AtlasLearningTest {
    final ObjectMapper json=new ObjectMapper();
    @Test void reviewWeekStartsOnSaturdayInIndia(){
        assertEquals(LocalDate.parse("2026-12-05"),AtlasLearning.weekOf(Instant.parse("2026-12-05T08:39:00Z")),"Saturday itself");
        assertEquals(LocalDate.parse("2026-12-05"),AtlasLearning.weekOf(Instant.parse("2026-12-11T12:00:00Z")),"the following Friday");
        assertEquals(LocalDate.parse("2026-12-05"),AtlasLearning.weekOf(Instant.parse("2026-12-04T19:00:00Z")),"Friday 19:00 UTC is already Saturday 00:30 IST");
        assertEquals(LocalDate.parse("2026-11-28"),AtlasLearning.weekOf(Instant.parse("2026-12-04T18:00:00Z")),"Friday 23:30 IST is the old week");
    }
    @Test void approvedLessonsMergePerAssetAndIgnoreUnknownRules(){
        var rows=new ArrayList<Map<String,Object>>();
        rows.add(Map.of("id",1L,"symbol","XAUUSD","rule","skipSession","value","Asia"));
        rows.add(Map.of("id",2L,"symbol","XAUUSD","rule","skipSession","value","Asia"));
        rows.add(Map.of("id",3L,"symbol","XAUUSD","rule","skipSession","value","Rollover"));
        rows.add(Map.of("id",4L,"symbol","XAUUSD","rule","maxExt","value","1.0"));
        rows.add(Map.of("id",5L,"symbol","XAUUSD","rule","maxExt","value","1.2"));
        rows.add(Map.of("id",6L,"symbol","BTCUSD","rule","requireAligned","value","true"));
        rows.add(Map.of("id",7L,"symbol","BTCUSD","rule","placeOrder","value","1"));
        rows.add(Map.of("id",8L,"symbol","EURUSD","rule","maxExt","value","1"));
        var m=AtlasLearning.merge(rows,json);
        assertEquals("[\"Asia\",\"Rollover\"]",m.path("XAUUSD").path("skipSessions").toString());
        assertEquals(1.2,m.path("XAUUSD").path("maxExt").asDouble(),"the later approval wins");
        assertTrue(m.path("BTCUSD").path("requireAligned").asBoolean());
        assertFalse(m.path("BTCUSD").has("placeOrder"),"only known engine rules pass through");
        assertFalse(m.has("EURUSD"));assertFalse(m.has("XAGUSD"),"silver keeps the engine's own rules");
    }
}
