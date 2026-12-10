package io.mrta.simulator.config;

import org.springframework.boot.security.autoconfigure.actuate.web.servlet.EndpointRequest;
import org.springframework.context.annotation.Bean;
import org.springframework.context.annotation.Configuration;
import org.springframework.core.annotation.Order;
import org.springframework.http.HttpStatus;
import org.springframework.security.config.annotation.web.builders.HttpSecurity;
import org.springframework.security.config.annotation.web.configuration.EnableWebSecurity;
import org.springframework.security.config.http.SessionCreationPolicy;
import org.springframework.security.web.SecurityFilterChain;
import org.springframework.security.web.authentication.HttpStatusEntryPoint;
import org.springframework.security.web.header.writers.ReferrerPolicyHeaderWriter;

/**
 * Platform security baseline.
 *
 * <ul>
 *   <li>Browser and API are same-origin (Next.js rewrites {@code /api/v1/**} in dev, the
 *       reverse proxy does it in production), so no CORS is configured: any other
 *       origin is refused by the browser.</li>
 *   <li>Session cookie: HttpOnly, SameSite=Lax, Secure in prod (application.yml).</li>
 *   <li>CSRF: double-submit token. The {@code XSRF-TOKEN} cookie is readable by the
 *       frontend, which echoes it in {@code X-XSRF-TOKEN} on every unsafe request.</li>
 *   <li>Unauthenticated API calls get a 401, never a login-page redirect.</li>
 * </ul>
 */
@Configuration(proxyBeanMethods = false)
@EnableWebSecurity
class SecurityConfig {

    /**
     * Actuator runs on its own management port, which the reverse proxy never publishes.
     * Only health and info are exposed there, unauthenticated, for container health checks.
     */
    @Bean
    @Order(1)
    SecurityFilterChain managementSecurity(HttpSecurity http) throws Exception {
        http
                .securityMatcher(EndpointRequest.toAnyEndpoint())
                .authorizeHttpRequests(auth -> auth
                        .requestMatchers(EndpointRequest.to("health", "info")).permitAll()
                        .anyRequest().denyAll())
                .csrf(csrf -> csrf.disable())
                .sessionManagement(s -> s.sessionCreationPolicy(SessionCreationPolicy.STATELESS));
        return http.build();
    }

    @Bean
    @Order(2)
    SecurityFilterChain apiSecurity(HttpSecurity http, io.mrta.simulator.platform.account.PlatformAccountRepository accounts,
            @org.springframework.beans.factory.annotation.Value("${mrta.auth.session-check-interval:PT10S}") java.time.Duration sessionCheck,
            @org.springframework.beans.factory.annotation.Value("${mrta.auth.session-max-age:P7D}") java.time.Duration sessionMaxAge,
            java.time.Clock clock, io.mrta.simulator.platform.account.AccountActivityService activity) throws Exception {
        var sessionFilter = new io.mrta.simulator.platform.auth.AccountSessionFilter(accounts, sessionCheck, sessionMaxAge, clock);
        http
                .addFilterAfter(sessionFilter, org.springframework.security.web.context.SecurityContextHolderFilter.class)
                // After the account check: only a still-valid session's successful changes count as activity.
                .addFilterAfter(new io.mrta.simulator.platform.auth.QualifyingActivityFilter(activity),
                        io.mrta.simulator.platform.auth.AccountSessionFilter.class)
                .addFilterAfter(new io.mrta.simulator.platform.guest.GuestRestrictionFilter(),
                        io.mrta.simulator.platform.auth.QualifyingActivityFilter.class)
                .authorizeHttpRequests(auth -> auth
                        .requestMatchers("/api/v1/meta", "/api/v1/openapi/**", "/swagger-ui/**", "/swagger-ui.html").permitAll()
                        .requestMatchers("/api/v1/auth/**").permitAll()
                        // Starting a guest demo (challenge, then create); ending one needs the guest's own session.
                        .requestMatchers("/api/v1/guest/info", "/api/v1/guest/challenge", "/api/v1/guest/start").permitAll()
                        // Development mail aids (outbox, local mail links): 404 unless switched on (never in production), and
                        // then only for a client on this computer connecting directly (LocalOnly checks the connection
                        // itself). Outside /api so no proxy routes to them. The old /api/v1/dev/outbox always answers 404.
                        // mail-help only says which aid, if any, the sign-up pages may offer.
                        .requestMatchers("/dev/outbox", "/dev/local-mail-link", "/api/v1/dev/outbox", "/api/v1/dev/mail-help").permitAll()
                        // Protected platform administration. Never grants access to anyone's environment.
                        .requestMatchers("/api/v1/admin/**").hasRole("PLATFORM_ADMIN")
                        .requestMatchers("/error").permitAll()
                        .anyRequest().authenticated())
                .csrf(csrf -> csrf.spa())
                .sessionManagement(s -> s.sessionCreationPolicy(SessionCreationPolicy.IF_REQUIRED))
                .exceptionHandling(e -> e.authenticationEntryPoint(new ProblemAuthenticationEntryPoint()))
                .requestCache(c -> c.disable()) // an API: never create sessions for anonymous requests to replay later
                .formLogin(f -> f.disable())
                .httpBasic(b -> b.disable())
                .logout(l -> l.disable())
                .headers(h -> h
                        .referrerPolicy(r -> r.policy(ReferrerPolicyHeaderWriter.ReferrerPolicy.STRICT_ORIGIN_WHEN_CROSS_ORIGIN))
                        .contentSecurityPolicy(c -> c.policyDirectives("frame-ancestors 'none'")));
        return http.build();
    }
}
