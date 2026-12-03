package io.mrta.simulator.environments;

import io.mrta.simulator.common.api.ApiException;
import io.mrta.simulator.common.tenancy.EnvironmentContext;
import io.mrta.simulator.platform.auth.CurrentPlatformUser;
import jakarta.servlet.DispatcherType;
import jakarta.servlet.http.HttpServletRequest;
import jakarta.servlet.http.HttpServletResponse;
import java.util.Map;
import java.util.UUID;
import org.springframework.stereotype.Component;
import org.springframework.web.servlet.HandlerInterceptor;
import org.springframework.web.servlet.HandlerMapping;

/**
 * For every {@code /api/v1/environments/{environmentId}/**} request: checks that the
 * signed-in platform account owns the environment and that it is READY, then puts it in
 * {@link EnvironmentContext} for the rest of the request. The id comes from the URL, but
 * it is only trusted after this ownership check.
 */
@Component
public class EnvironmentScopeInterceptor implements HandlerInterceptor {

    private static final String SCOPE_ATTR = EnvironmentScopeInterceptor.class.getName() + ".scope";
    /** The environment of this request (UUID), for filters that run around the handler. */
    public static final String ENVIRONMENT_ATTR = "mrta.request.environment";

    private final EnvironmentService environments;

    public EnvironmentScopeInterceptor(EnvironmentService environments) {
        this.environments = environments;
    }

    @Override
    public boolean preHandle(HttpServletRequest request, HttpServletResponse response, Object handler) {
        @SuppressWarnings("unchecked")
        Map<String, String> vars = (Map<String, String>) request.getAttribute(HandlerMapping.URI_TEMPLATE_VARIABLES_ATTRIBUTE);
        String raw = vars == null ? null : vars.get("environmentId");
        if (raw == null) {
            return true;
        }
        UUID id;
        try {
            id = UUID.fromString(raw);
        } catch (IllegalArgumentException e) {
            throw ApiException.notFound("Environment");
        }
        TrainingEnvironment env;
        try {
            env = environments.requireUsable(id, CurrentPlatformUser.require());
        } catch (ApiException e) {
            // A stream's completion is re-dispatched (ASYNC) after its response is committed; ownership was checked on the
            // first dispatch. If the environment was deleted or fenced since, end quietly instead of failing a sent response.
            if (request.getDispatcherType() == DispatcherType.ASYNC && response.isCommitted()) {
                return false;
            }
            throw e;
        }
        request.setAttribute(SCOPE_ATTR, EnvironmentContext.enter(env.getId()));
        request.setAttribute(ENVIRONMENT_ATTR, env.getId());
        environments.recordActivity(env.getId());
        return true;
    }

    @Override
    public void afterCompletion(HttpServletRequest request, HttpServletResponse response, Object handler, Exception ex) {
        if (request.getAttribute(SCOPE_ATTR) instanceof EnvironmentContext.Scope scope) {
            scope.close();
        }
    }
}
