package com.riyanlab;

import jakarta.servlet.http.Cookie;
import jakarta.servlet.http.HttpServletRequest;
import org.springframework.beans.factory.annotation.Value;
import org.springframework.boot.context.event.ApplicationReadyEvent;
import org.springframework.context.event.EventListener;
import org.springframework.http.HttpStatus;
import org.springframework.http.ResponseCookie;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.security.crypto.bcrypt.BCryptPasswordEncoder;
import org.springframework.stereotype.Service;
import org.springframework.web.server.ResponseStatusException;

import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;
import java.security.SecureRandom;
import java.time.Instant;
import java.time.temporal.ChronoUnit;
import java.util.*;
import java.util.regex.Pattern;
import java.util.HexFormat;
import java.sql.Timestamp;

@Service
public class AuthService {
    public record Identity(long id, String username, String role) {}
    private static final Pattern USERNAME = Pattern.compile("[a-zA-Z0-9_-]{3,48}");
    private static final Set<String> ROLES = Set.of("admin", "user", "guest");
    private static final long SESSION_SECONDS = 7 * 24 * 3600;
    private final JdbcTemplate jdbc;
    private final BCryptPasswordEncoder hasher = new BCryptPasswordEncoder(12);
    private final SecureRandom random = new SecureRandom();
    // Compared against when the username is unknown, so response time does not reveal which usernames exist.
    private final String dummyHash = hasher.encode("riyan-lab-timing-equaliser");
    private static final long DEVICE_SECONDS = 90L * 24 * 3600;

    @Value("${RIYAN_BOOTSTRAP_ADMIN_USER:}")
    private String bootstrapUser;
    @Value("${RIYAN_BOOTSTRAP_ADMIN_PASSWORD:}")
    private String bootstrapPassword;
    @Value("${APP_ENV:production}")
    private String appEnvironment;
    @Value("${RIYAN_BOOTSTRAP_ADMIN_RESET:false}")
    private boolean stagingAdminReset;

    public AuthService(JdbcTemplate jdbc) { this.jdbc = jdbc; }

    @EventListener(ApplicationReadyEvent.class)
    public void bootstrapAdmin() {
        Integer count = jdbc.queryForObject("SELECT count(*) FROM auth_users", Integer.class);
        // Recovery is deliberately staging-only and explicit. NEVER auto-reset live credentials.
        if (count != null && count > 0) {
            if (!stagingAdminReset) {
                if (bootstrapPassword != null && !bootstrapPassword.isEmpty())
                    System.err.println("Riyan Lab: RIYAN_BOOTSTRAP_ADMIN_PASSWORD is still set but accounts already exist. Remove it from the Render environment.");
                return;
            }
            if (!"staging".equalsIgnoreCase(appEnvironment)) {
                throw new IllegalStateException("RIYAN_BOOTSTRAP_ADMIN_RESET is permitted in staging only");
            }
            if (!validUsername(bootstrapUser) || bootstrapPassword == null || bootstrapPassword.length() < 12 || tooLong(bootstrapPassword)) {
                throw new IllegalStateException("Staging admin reset requires valid username and a password of 12+ characters and at most 72 bytes");
            }
            int updated = jdbc.update("""
                UPDATE auth_users SET password_hash=?, active=true, failed_logins=0,
                   locked_until=NULL, updated_at=now()
                WHERE username=? AND role='admin'
                """,hasher.encode(bootstrapPassword),bootstrapUser);
            if (updated != 1) {
                throw new IllegalStateException("Cannot recover admin: matching staging admin account not found");
            }
            jdbc.update("DELETE FROM auth_sessions WHERE user_id=(SELECT id FROM auth_users WHERE username=?)",bootstrapUser);
            activity(bootstrapUser, "STAGING_ADMIN_RECOVERY", "auth_users", bootstrapUser, "{}");
            System.out.println("Staging admin credential recovered. IMPORTANT: remove RIYAN_BOOTSTRAP_ADMIN_RESET after one successful deploy.");
            return;
        }
        if (!validUsername(bootstrapUser) || bootstrapPassword == null || bootstrapPassword.length() < 12 || tooLong(bootstrapPassword)) {
            System.err.println("Riyan Lab: configure RIYAN_BOOTSTRAP_ADMIN_USER and RIYAN_BOOTSTRAP_ADMIN_PASSWORD (12+ chars, at most 72 bytes) to create the first admin.");
            return;
        }
        jdbc.update("INSERT INTO auth_users(username,password_hash,role) VALUES(?,?,'admin') ON CONFLICT(username) DO NOTHING",
            bootstrapUser, hasher.encode(bootstrapPassword));
        activity(bootstrapUser, "BOOTSTRAP_ADMIN", "auth_users", bootstrapUser, "{}");
    }

    private boolean validUsername(String u) { return u != null && USERNAME.matcher(u).matches(); }
    private String randomSecret() {
        byte[] bytes = new byte[32];
        random.nextBytes(bytes);
        return Base64.getUrlEncoder().withoutPadding().encodeToString(bytes);
    }
    private String digest(String value) {
        try {
            return HexFormat.of().formatHex(MessageDigest.getInstance("SHA-256")
                .digest(value.getBytes(StandardCharsets.UTF_8)));
        } catch (Exception e) { throw new IllegalStateException(e); }
    }
    private String cookie(HttpServletRequest request, String name) {
        if (request.getCookies() == null) return null;
        for (Cookie cookie : request.getCookies())
            if (name.equals(cookie.getName())) return cookie.getValue();
        return null;
    }

    public String sessionCookie(String token, boolean secure) {
        return ResponseCookie.from("RIYAN_SESSION", token).httpOnly(true).secure(secure)
            .sameSite("Strict").path("/api/v1").maxAge(SESSION_SECONDS).build().toString();
    }
    public String csrfCookie(String token, boolean secure) {
        return ResponseCookie.from("RIYAN_CSRF", token).httpOnly(false).secure(secure)
            .sameSite("Strict").path("/").maxAge(SESSION_SECONDS).build().toString();
    }
    public String expireSessionCookie(boolean secure) {
        return ResponseCookie.from("RIYAN_SESSION", "").httpOnly(true).secure(secure)
            .sameSite("Strict").path("/api/v1").maxAge(0).build().toString();
    }
    public String expireCsrfCookie(boolean secure) {
        return ResponseCookie.from("RIYAN_CSRF", "").httpOnly(false).secure(secure)
            .sameSite("Strict").path("/").maxAge(0).build().toString();
    }

    public Map<String,Object> login(String username, String password, HttpServletRequest request) {
        if (username == null || password == null || password.length() > 1024 || username.length() > 64)
            throw unauthorized();
        var rows = jdbc.queryForList(
          "SELECT id, username, password_hash, role, active, failed_logins, locked_until FROM auth_users WHERE username=?",
          username);
        if (rows.isEmpty()) { hasher.matches(password, dummyHash); throw unauthorized(); }
        var row = rows.get(0);
        long id = ((Number)row.get("id")).longValue();
        boolean active = Boolean.TRUE.equals(row.get("active"));
        Timestamp until = (Timestamp) row.get("locked_until");
        // A lock stops strangers guessing, but a browser that already signed in as this user may still try,
        // so nobody can lock the owner out just by typing wrong passwords.
        boolean locked = until != null && until.toInstant().isAfter(Instant.now()) && !trustedDevice(request, id);
        if (!active || locked) { hasher.matches(password, dummyHash); throw unauthorized(); }
        if (!hasher.matches(password, (String)row.get("password_hash"))) {
            jdbc.update("UPDATE auth_users SET failed_logins=failed_logins+1, locked_until=CASE WHEN failed_logins+1>=5 THEN now()+interval '15 minutes' ELSE NULL END WHERE id=?",id);
            activity(username,"LOGIN_FAILED","auth_users",username,"{}");
            throw unauthorized();
        }
        jdbc.update("UPDATE auth_users SET failed_logins=0,locked_until=NULL WHERE id=?",id);
        String token = randomSecret(), csrf = randomSecret();
        jdbc.update("INSERT INTO auth_sessions(token_hash,user_id,csrf_hash,expires_at) VALUES(?,?,?,?)",
            digest(token),id,digest(csrf),Timestamp.from(Instant.now().plus(SESSION_SECONDS, ChronoUnit.SECONDS)));
        activity(username, "LOGIN", "auth_sessions", null, "{}");
        String device = randomSecret();
        jdbc.update("INSERT INTO auth_trusted_devices(token_hash,user_id,expires_at) VALUES(?,?,?)",
            digest(device),id,Timestamp.from(Instant.now().plus(DEVICE_SECONDS, ChronoUnit.SECONDS)));
        return Map.of("username",username,"role",row.get("role"),"token",token,"csrf",csrf,"device",device,"permissions",permissions());
    }
    private boolean trustedDevice(HttpServletRequest request, long userId) {
        String device = cookie(request, "RIYAN_DEVICE");
        if (device == null || device.isBlank() || device.length() > 128) return false;
        Integer n = jdbc.queryForObject("SELECT count(*) FROM auth_trusted_devices WHERE token_hash=? AND user_id=? AND expires_at>now()",
            Integer.class, digest(device), userId);
        return n != null && n > 0;
    }
    public String deviceCookie(String token, boolean secure) {
        return ResponseCookie.from("RIYAN_DEVICE", token).httpOnly(true).secure(secure)
            .sameSite("Strict").path("/api/v1/auth").maxAge(DEVICE_SECONDS).build().toString();
    }
    /** Expired sessions and device marks are useless; keep the tables small. */
    @org.springframework.scheduling.annotation.Scheduled(initialDelay=600_000L, fixedDelay=6*3600_000L)
    public void purgeExpired() {
        try {
            jdbc.update("DELETE FROM auth_sessions WHERE expires_at<now()");
            jdbc.update("DELETE FROM auth_trusted_devices WHERE expires_at<now()");
        } catch (RuntimeException e) {
            org.slf4j.LoggerFactory.getLogger(AuthService.class).warn("Session purge failed: {}", e.getMessage());
        }
    }

    private ResponseStatusException unauthorized() {
        return new ResponseStatusException(HttpStatus.UNAUTHORIZED, "Invalid credentials or session");
    }
    public Identity require(HttpServletRequest request, boolean mutation) {
        String token = cookie(request,"RIYAN_SESSION");
        if (token == null || token.isBlank()) throw unauthorized();
        var rows = jdbc.queryForList("""
            SELECT u.id,u.username,u.role,s.csrf_hash
            FROM auth_sessions s
            JOIN auth_users u ON u.id=s.user_id
            WHERE s.token_hash=? AND s.expires_at>now() AND u.active=true
            """,digest(token));
        if (rows.isEmpty()) throw unauthorized();
        if (mutation) {
            String csrfHeader = request.getHeader("X-CSRF-Token");
            String csrfCookie = cookie(request, "RIYAN_CSRF");
            String expected = (String)rows.get(0).get("csrf_hash");
            if (csrfHeader == null || csrfCookie == null ||
                !MessageDigest.isEqual(csrfHeader.getBytes(StandardCharsets.UTF_8),csrfCookie.getBytes(StandardCharsets.UTF_8)) ||
                !MessageDigest.isEqual(digest(csrfHeader).getBytes(StandardCharsets.UTF_8),expected.getBytes(StandardCharsets.UTF_8)))
                throw new ResponseStatusException(HttpStatus.FORBIDDEN, "CSRF check failed");
        }
        var row=rows.get(0);
        return new Identity(((Number)row.get("id")).longValue(),(String)row.get("username"),(String)row.get("role"));
    }
    public Identity admin(HttpServletRequest request, boolean mutation) {
        Identity identity = require(request,mutation);
        if (!"admin".equals(identity.role())) throw new ResponseStatusException(HttpStatus.FORBIDDEN);
        return identity;
    }
    public void mayRead(Identity identity,String type) {
        if ("guest".equals(identity.role()) && !Set.of("auto-signals","low-profit","news-alerts").contains(type))
            throw new ResponseStatusException(HttpStatus.FORBIDDEN);
    }
    public void mayWrite(Identity identity,String type) {
        if ("guest".equals(identity.role())) throw new ResponseStatusException(HttpStatus.FORBIDDEN);
        if (!"admin".equals(identity.role()) && "tab-state".equals(type))
            throw new ResponseStatusException(HttpStatus.FORBIDDEN);
    }
    public void logout(HttpServletRequest req,Identity identity) {
        String token=cookie(req,"RIYAN_SESSION");
        if(token!=null)jdbc.update("DELETE FROM auth_sessions WHERE token_hash=?",digest(token));
        activity(identity.username(),"LOGOUT","auth_sessions",null,"{}");
    }

    public void activity(String username,String action,String type,String id,String json) {
        jdbc.update("INSERT INTO user_activity(username,action,entity_type,entity_id,details) VALUES(?,?,?,?,?::jsonb)",
            username,action,type,id,json == null ? "{}":json);
    }
    public Map<String,Map<String,Boolean>> permissions() {
        Map<String,Map<String,Boolean>> result=new LinkedHashMap<>();
        result.put("user",new LinkedHashMap<>());result.put("guest",new LinkedHashMap<>());
        jdbc.query("SELECT role,feature,allowed FROM app_permissions",rs->{
            result.computeIfAbsent(rs.getString("role"),x->new LinkedHashMap<>())
                .put(rs.getString("feature"),rs.getBoolean("allowed"));
        });
        return result;
    }
    public void setPermission(Identity actor,String role,String feature,boolean allowed) {
        if (!Set.of("user","guest").contains(role) ||
            !Set.of("dashboard","prices","chart","signals","historyHigh","historyMed","historyOverall","analysis","session","flow","manual","research","analytics","pnlReport","info").contains(feature))
            throw new ResponseStatusException(HttpStatus.BAD_REQUEST);
        jdbc.update("""
          INSERT INTO app_permissions(role,feature,allowed,changed_by) VALUES(?,?,?,?)
          ON CONFLICT(role,feature) DO UPDATE SET allowed=excluded.allowed, changed_by=excluded.changed_by,changed_at=now()
        """,role,feature,allowed,actor.username());
        activity(actor.username(),"UPDATE_PERMISSION","app_permissions",role+":"+feature,"{}");
    }
    public List<Map<String,Object>> users() {
        return jdbc.queryForList("SELECT username,role,active,created_at,updated_at FROM auth_users ORDER BY username");
    }
    // Policy applies to creating, resetting and changing passwords. A guest
    // password can be empty (no minimum/complexity rule), but remains BCrypt-hashed.
    private int minimumPasswordLength(String role) {
        return switch(role) {
            case "admin" -> 12;
            case "user" -> 5;
            case "guest" -> 0;
            default -> throw new ResponseStatusException(HttpStatus.BAD_REQUEST,"Invalid role");
        };
    }
    /** BCrypt refuses more than 72 bytes; accented letters and emoji take several bytes each. */
    static boolean tooLong(String password){return password.getBytes(StandardCharsets.UTF_8).length>72;}
    private void validatePassword(String role, String password) {
        int required=minimumPasswordLength(role);
        if(password == null || password.length()<required || tooLong(password))
            throw new ResponseStatusException(HttpStatus.BAD_REQUEST,
                "Password for "+role+" must contain at least "+required+" characters (maximum 72 bytes, about 72 letters)");
    }
    public void createUser(Identity actor,String username,String password,String role) {
        // "--" separates owner and key in record ids ("<user>--..."), so it cannot appear inside a new username.
        if (!validUsername(username) || username.contains("--") || !ROLES.contains(role))
            throw new ResponseStatusException(HttpStatus.BAD_REQUEST,"Invalid username or role");
        validatePassword(role,password);
        jdbc.update("INSERT INTO auth_users(username,password_hash,role) VALUES(?,?,?)",
            username,hasher.encode(password),role);
        activity(actor.username(),"CREATE_USER","auth_users",username,"{}");
    }
    private int rank(String role) {
        return switch(role) {
            case "admin" -> 3;
            case "user" -> 2;
            case "guest" -> 1;
            default -> 0;
        };
    }
    // Elevated permissions always require a NEW password satisfying the target
    // role's policy. Existing sessions are invalidated when roles change.
    public void changeRole(Identity actor,String username,String role,String newPassword) {
        if (!ROLES.contains(role) || !validUsername(username) || actor.username().equals(username))
            throw new ResponseStatusException(HttpStatus.BAD_REQUEST);
        String oldRole=jdbc.query("SELECT role FROM auth_users WHERE username=?",
            rs->rs.next()?rs.getString(1):null,username);
        if(oldRole==null)throw new ResponseStatusException(HttpStatus.NOT_FOUND);
        if(rank(role)>rank(oldRole)) {
            validatePassword(role,newPassword);
            jdbc.update("""
                UPDATE auth_users SET role=?,password_hash=?,failed_logins=0,locked_until=NULL,updated_at=now()
                WHERE username=?
                """,role,hasher.encode(newPassword),username);
        } else {
            jdbc.update("UPDATE auth_users SET role=?,updated_at=now() WHERE username=?",role,username);
        }
        jdbc.update("DELETE FROM auth_sessions WHERE user_id=(SELECT id FROM auth_users WHERE username=?)",username);
        jdbc.update("DELETE FROM auth_trusted_devices WHERE user_id=(SELECT id FROM auth_users WHERE username=?)",username);
        activity(actor.username(),"CHANGE_ROLE","auth_users",username,"{}");
    }
    public void resetPassword(Identity actor,String username,String password) {
        if (!validUsername(username)) throw new ResponseStatusException(HttpStatus.BAD_REQUEST);
        String role=jdbc.query("SELECT role FROM auth_users WHERE username=?",
            rs->rs.next()?rs.getString(1):null,username);
        if(role==null)throw new ResponseStatusException(HttpStatus.NOT_FOUND);
        validatePassword(role,password);
        jdbc.update("UPDATE auth_users SET password_hash=?,failed_logins=0,locked_until=NULL,updated_at=now() WHERE username=?",
            hasher.encode(password),username);
        jdbc.update("DELETE FROM auth_sessions WHERE user_id=(SELECT id FROM auth_users WHERE username=?)",username);
        jdbc.update("DELETE FROM auth_trusted_devices WHERE user_id=(SELECT id FROM auth_users WHERE username=?)",username);
        activity(actor.username(),"RESET_PASSWORD","auth_users",username,"{}");
    }
    public void changeOwnPassword(Identity identity,String oldPassword,String password) {
        String role=jdbc.queryForObject("SELECT role FROM auth_users WHERE id=?",String.class,identity.id());
        validatePassword(role,password);
        String hash=jdbc.queryForObject("SELECT password_hash FROM auth_users WHERE id=?",String.class,identity.id());
        if(!hasher.matches(oldPassword==null?"":oldPassword,hash))throw unauthorized();
        resetPassword(identity,identity.username(),password);
    }
}
