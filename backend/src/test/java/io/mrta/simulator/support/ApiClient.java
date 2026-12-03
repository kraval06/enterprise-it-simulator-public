package io.mrta.simulator.support;

import java.net.CookieManager;
import java.net.CookiePolicy;
import java.net.URI;
import java.net.http.HttpClient;
import java.net.http.HttpRequest;
import java.net.http.HttpResponse;
import tools.jackson.databind.JsonNode;
import tools.jackson.databind.json.JsonMapper;

/** One browser: its own cookie jar (platform session + XSRF cookie), sending the CSRF header like the frontend does. */
public final class ApiClient {

    public record Response(int status, JsonNode json, String body) {
        public String text(String pointer) {
            return json.at(pointer).asString();
        }
    }

    private static final JsonMapper JSON = JsonMapper.builder().build();
    private final HttpClient http;
    private final String base;
    private final CookieManager cookies;

    public ApiClient(int port) {
        this.base = "http://localhost:" + port;
        this.cookies = new CookieManager(null, CookiePolicy.ACCEPT_ALL);
        this.http = HttpClient.newBuilder().cookieHandler(cookies).build();
    }

    public Response get(String path) {
        return send(HttpRequest.newBuilder(URI.create(base + path)).GET());
    }

    public Response post(String path, Object body) {
        return send(withCsrf(path).POST(publisher(body)).header("Content-Type", "application/json"));
    }

    public Response patch(String path, Object body) {
        return send(withCsrf(path).method("PATCH", publisher(body)).header("Content-Type", "application/json"));
    }

    public Response put(String path, Object body) {
        return send(withCsrf(path).PUT(publisher(body)).header("Content-Type", "application/json"));
    }

    public Response delete(String path) {
        return send(withCsrf(path).DELETE());
    }

    public Response delete(String path, Object body) {
        return send(withCsrf(path).method("DELETE", publisher(body)).header("Content-Type", "application/json"));
    }

    /** Registers and signs in a trainee; returns the environment id. */
    public String register(String email, String name, String password) {
        Response r = post("/api/v1/auth/register", java.util.Map.of("email", email, "displayName", name, "password", password));
        if (r.status() != 201) {
            throw new AssertionError("register failed: " + r.status() + " " + r.body());
        }
        return r.text("/environment/id");
    }

    public Response simSignIn(String env, String username, String password) {
        return post("/api/v1/environments/" + env + "/sim-session", java.util.Map.of("username", username, "password", password));
    }

    /** Like the frontend: read the XSRF-TOKEN cookie (fetching it first if needed) and echo it in the header. */
    private HttpRequest.Builder withCsrf(String path) {
        String token = xsrfCookie();
        if (token == null) {
            get("/api/v1/auth/csrf");
            token = xsrfCookie();
        }
        return HttpRequest.newBuilder(URI.create(base + path)).header("X-XSRF-TOKEN", token == null ? "" : token);
    }

    private String xsrfCookie() {
        return cookies.getCookieStore().getCookies().stream().filter(c -> c.getName().equals("XSRF-TOKEN"))
                .map(java.net.HttpCookie::getValue).findFirst().orElse(null);
    }

    private static HttpRequest.BodyPublisher publisher(Object body) {
        return body == null ? HttpRequest.BodyPublishers.noBody() : HttpRequest.BodyPublishers.ofString(JSON.writeValueAsString(body));
    }

    private Response send(HttpRequest.Builder b) {
        try {
            HttpResponse<String> res = http.send(b.build(), HttpResponse.BodyHandlers.ofString());
            JsonNode json = res.body() == null || res.body().isBlank() ? JSON.nullNode() : JSON.readTree(res.body());
            return new Response(res.statusCode(), json, res.body());
        } catch (Exception e) {
            throw new RuntimeException(e);
        }
    }
}
