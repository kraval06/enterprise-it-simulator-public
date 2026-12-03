package io.mrta.simulator.simidentity;

import jakarta.servlet.http.HttpServletRequest;

/** Public access to the simulated sign-in's session adapter, for controllers outside this package. */
public final class HttpSessions {

    private HttpSessions() {
    }

    public static SessionAttributes reading(HttpServletRequest request) {
        return HttpSessionAttributes.reading(request);
    }

    public static SessionAttributes writing(HttpServletRequest request) {
        return HttpSessionAttributes.writing(request);
    }
}
