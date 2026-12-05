package com.riyanlab;

import jakarta.servlet.http.HttpServletRequest;
import org.springframework.web.bind.annotation.*;
import java.util.Map;

/** ATLAS: briefing, tasks and background status (read only), weekly lessons and trader calls.
 *  The only writes are an admin's decision on a lesson and an admin's "run review now". */
@RestController
@RequestMapping("/api/v1/agents")
public class AgentsController {
    private final AuthService auth;private final LeadAgent lead;private final AtlasLearning learning;
    AgentsController(AuthService auth,LeadAgent lead,AtlasLearning learning){this.auth=auth;this.lead=lead;this.learning=learning;}
    @GetMapping("/lead") public Map<String,Object> lead(HttpServletRequest request){return lead.view(auth.require(request,false));}
    @GetMapping("/learning") public Map<String,Object> learning(HttpServletRequest request){
        var user=auth.require(request,false);
        if(!java.util.Set.of("admin","user").contains(user.role()))throw new org.springframework.web.server.ResponseStatusException(org.springframework.http.HttpStatus.FORBIDDEN);
        return learning.view(user);
    }
    /** Approved lessons per asset, read by the browser engine (same map the server scanner gets). */
    @GetMapping("/lessons/active") public Object activeLessons(HttpServletRequest request){auth.require(request,false);return learning.active();}
    @PostMapping("/lessons/{id}") public Map<String,Object> decide(HttpServletRequest request,@PathVariable long id,@RequestBody Map<String,String> body){
        learning.decide(auth.admin(request,true),id,body==null?null:body.get("decision"));return Map.of("ok",true);
    }
    @PostMapping("/learning/run") public Map<String,Object> run(HttpServletRequest request){return learning.runNow(auth.admin(request,true));}
}
