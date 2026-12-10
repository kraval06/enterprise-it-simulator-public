package io.mrta.simulator.platform.mail;

import jakarta.servlet.ServletRequest;
import jakarta.servlet.ServletRequestWrapper;
import jakarta.servlet.http.HttpServletRequest;
import java.net.InetAddress;
import java.net.URI;
import java.util.Arrays;
import java.util.List;
import java.util.Locale;
import java.util.regex.Pattern;
import org.springframework.http.HttpHeaders;
import org.springframework.http.HttpStatus;
import org.springframework.http.MediaType;
import org.springframework.http.ResponseEntity;
import org.springframework.web.util.HtmlUtils;

/**
 * The one test for "a browser (or command) on the computer running the backend, connecting to it directly", used by the
 * development mail aids (the outbox and the local mail links), which expose one-time links.
 *
 * <p>Decided only from facts a remote client can't forge:
 * <ul>
 *   <li>the TCP peer of the connection itself, read from the container's request under Spring's forwarded-header wrapper
 *       (which would otherwise substitute X-Forwarded-For), must be a loopback address;</li>
 *   <li>no proxy header at all: a proxy on this computer (the Next.js dev server, Caddy, a tunnel) connects from loopback
 *       on behalf of someone else;</li>
 *   <li>the Host header must name loopback, which defeats DNS rebinding (an extra condition, never proof on its own).</li>
 * </ul>
 * The endpoints that use it live outside /api, so neither the Next.js rewrites nor the production Caddy routes reach them,
 * and no server-side page fetches them: a request relayed by the frontend server (which also comes from loopback, without
 * proxy headers) can't happen.
 */
final class LocalOnly {

    /** Headers a reverse proxy, tunnel or CDN adds. Their presence means the request didn't come straight from a client. */
    static final List<String> PROXY_HEADERS = List.of("forwarded", "x-forwarded-for", "x-forwarded-host", "x-forwarded-proto",
            "x-forwarded-port", "x-forwarded-prefix", "x-forwarded-server", "x-real-ip", "x-client-ip", "x-cluster-client-ip",
            "true-client-ip", "cf-connecting-ip", "fastly-client-ip", "x-original-forwarded-for", "via");

    /** Dotted-decimal IPv4, or anything with a colon (IPv6): both parsed by InetAddress without a DNS lookup. */
    private static final Pattern IP_LITERAL = Pattern.compile("\\d{1,3}(\\.\\d{1,3}){3}|[0-9A-Fa-f.]*:[0-9A-Fa-f:.]*");

    private LocalOnly() {
    }

    /**
     * Fails startup when a development mail aid is switched on in a deployment: the prod profile, or a frontend origin that
     * isn't loopback (every shared or public server, Oracle Cloud included). Nothing is ever switched on implicitly.
     */
    static void assertLocalSetup(String setting, String[] profiles, String frontendOrigin) {
        if (Arrays.stream(profiles).anyMatch(p -> p.equalsIgnoreCase("prod") || p.equalsIgnoreCase("production"))) {
            throw new IllegalStateException(setting + " is for local development only: it can't be on with the prod profile");
        }
        String host;
        try {
            host = URI.create(frontendOrigin.trim()).getHost();
        } catch (RuntimeException e) {
            host = null;
        }
        if (host == null || !isLoopbackName(host)) {
            throw new IllegalStateException(setting + " needs MRTA_FRONTEND_ORIGIN on localhost (it is a local-only development aid); "
                    + "this backend is configured for a shared or public address");
        }
    }

    /** The request as the servlet container produced it: under Spring's forwarded-header wrapper, which rewrites the address. */
    static HttpServletRequest containerRequest(HttpServletRequest request) {
        ServletRequest r = request;
        while (r instanceof ServletRequestWrapper w) r = w.getRequest();
        return r instanceof HttpServletRequest h ? h : request;
    }

    /** Null when the request comes straight from this computer; otherwise why not (no secrets in it). Pass the container request. */
    static String refusal(HttpServletRequest raw) {
        if (!isLoopbackAddress(raw.getRemoteAddr())) return "The connection didn't come from this computer.";
        for (String h : PROXY_HEADERS) {
            if (raw.getHeader(h) != null) return "The request went through a proxy.";
        }
        String host = raw.getHeader(HttpHeaders.HOST);
        if (host == null || !isLoopbackName(stripPort(host))) return "Open it as http://127.0.0.1 or http://localhost.";
        return null;
    }

    /** A loopback IP literal. Never resolves a name (the container gives a literal; anything else is refused). */
    static boolean isLoopbackAddress(String addr) {
        if (addr == null || addr.isBlank() || !IP_LITERAL.matcher(addr).matches()) return false;
        try {
            return InetAddress.getByName(addr).isLoopbackAddress();
        } catch (Exception e) {
            return false;
        }
    }

    static boolean isLoopbackName(String host) {
        String h = host.toLowerCase(Locale.ROOT);
        if (h.startsWith("[") && h.endsWith("]")) h = h.substring(1, h.length() - 1);
        return h.equals("localhost") || isLoopbackAddress(h);
    }

    private static String stripPort(String host) {
        String h = host.trim();
        if (h.startsWith("[")) {
            int end = h.indexOf(']');
            return end < 0 ? h : h.substring(0, end + 1);
        }
        int colon = h.indexOf(':');
        return colon < 0 ? h : h.substring(0, colon);
    }

    /** A small HTML page; title and text are escaped, extraHtml is trusted (built by the caller from escaped parts). */
    static ResponseEntity<String> page(HttpStatus status, String title, String text, String extraHtml) {
        String html = """
                <!DOCTYPE html><html lang="en"><head><meta charset="utf-8"><meta name="referrer" content="no-referrer"><title>%1$s</title></head>
                <body style="font-family:system-ui,sans-serif;max-width:48rem;margin:3rem auto;padding:0 1rem;color:#1e293b">
                <h1 style="font-size:1.25rem">%1$s</h1><p>%2$s</p>%3$s</body></html>
                """.formatted(HtmlUtils.htmlEscape(title), HtmlUtils.htmlEscape(text), extraHtml);
        return ResponseEntity.status(status).contentType(MediaType.TEXT_HTML).header(HttpHeaders.CACHE_CONTROL, "no-store")
                .header("Referrer-Policy", "no-referrer").body(html);
    }

    /** What to tell someone refused: Docker can't prove locality, the command can (it runs inside the container). */
    static final String CLI_HINT = "<p>Running the backend in Docker? Its connections arrive from the Docker network, so it can't tell "
            + "that your browser is on this computer. Read the outbox from a terminal instead: <code>npm run dev:outbox</code> "
            + "(optionally followed by <code>-- you@example.com</code>).</p>";
}
