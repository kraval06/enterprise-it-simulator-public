package io.mrta.simulator.simidentity;

import jakarta.servlet.http.HttpServletRequest;
import jakarta.servlet.http.HttpSession;

/** {@link SessionAttributes} over the servlet session. {@code create=false} never creates a session just to read. */
final class HttpSessionAttributes implements SessionAttributes {

    private final HttpServletRequest request;
    private final boolean create;

    private HttpSessionAttributes(HttpServletRequest request, boolean create) {
        this.request = request;
        this.create = create;
    }

    static SessionAttributes reading(HttpServletRequest request) {
        return new HttpSessionAttributes(request, false);
    }

    static SessionAttributes writing(HttpServletRequest request) {
        return new HttpSessionAttributes(request, true);
    }

    @Override
    public Object get(String key) {
        HttpSession s = request.getSession(false);
        return s == null ? null : s.getAttribute(key);
    }

    @Override
    public void put(String key, Object value) {
        request.getSession(create).setAttribute(key, value);
    }

    @Override
    public void remove(String key) {
        HttpSession s = request.getSession(false);
        if (s != null) {
            s.removeAttribute(key);
        }
    }
}
