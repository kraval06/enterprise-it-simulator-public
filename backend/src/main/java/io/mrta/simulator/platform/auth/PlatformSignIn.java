package io.mrta.simulator.platform.auth;

import jakarta.servlet.http.HttpServletRequest;
import jakarta.servlet.http.HttpServletResponse;
import java.time.Clock;
import java.util.List;
import org.springframework.security.authentication.UsernamePasswordAuthenticationToken;
import org.springframework.security.core.authority.SimpleGrantedAuthority;
import org.springframework.security.core.context.SecurityContext;
import org.springframework.security.core.context.SecurityContextHolder;
import org.springframework.security.web.context.HttpSessionSecurityContextRepository;
import org.springframework.security.web.context.SecurityContextRepository;
import org.springframework.stereotype.Component;

/**
 * Puts a platform account into this browser's session: a new session id (defeats session fixation), the security
 * context, the account's session epoch (revocation) and the sign-in time (the 7-day maximum counts from it). The one
 * place a platform session starts, for a password sign-in and a guest demo alike.
 */
@Component
public class PlatformSignIn {

    private final SecurityContextRepository contextRepository = new HttpSessionSecurityContextRepository();
    private final AuthService auth;
    private final Clock clock;

    public PlatformSignIn(AuthService auth, Clock clock) {
        this.auth = auth;
        this.clock = clock;
    }

    public void signIn(PlatformPrincipal principal, HttpServletRequest req, HttpServletResponse res) {
        if (req.getSession(false) != null) {
            req.changeSessionId();
        }
        var authentication = new UsernamePasswordAuthenticationToken(principal, null,
                List.of(new SimpleGrantedAuthority("ROLE_" + principal.role().name())));
        SecurityContext context = SecurityContextHolder.createEmptyContext();
        context.setAuthentication(authentication);
        SecurityContextHolder.setContext(context);
        contextRepository.saveContext(context, req, res);
        req.getSession().setAttribute(AccountSessionFilter.EPOCH_KEY, auth.sessionEpoch(principal.accountId()));
        req.getSession().setAttribute(AccountSessionFilter.CHECKED_KEY, clock.millis());
        req.getSession().setAttribute(AccountSessionFilter.SIGNED_IN_AT_KEY, clock.millis());
    }
}
