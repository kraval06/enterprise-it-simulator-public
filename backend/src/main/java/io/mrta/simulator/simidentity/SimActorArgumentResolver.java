package io.mrta.simulator.simidentity;

import io.mrta.simulator.common.api.ApiException;
import jakarta.servlet.http.HttpServletRequest;
import org.springframework.core.MethodParameter;
import org.springframework.http.HttpStatus;
import org.springframework.stereotype.Component;
import org.springframework.web.bind.support.WebDataBinderFactory;
import org.springframework.web.context.request.NativeWebRequest;
import org.springframework.web.method.support.HandlerMethodArgumentResolver;
import org.springframework.web.method.support.ModelAndViewContainer;

/** Injects {@link SimActor} into controller methods, or answers 401 when nobody is signed in to the simulation. */
@Component
public class SimActorArgumentResolver implements HandlerMethodArgumentResolver {

    private final SimSessionService sessions;

    public SimActorArgumentResolver(SimSessionService sessions) {
        this.sessions = sessions;
    }

    @Override
    public boolean supportsParameter(MethodParameter parameter) {
        return parameter.getParameterType() == SimActor.class;
    }

    @Override
    public Object resolveArgument(MethodParameter parameter, ModelAndViewContainer mav, NativeWebRequest webRequest,
            WebDataBinderFactory binderFactory) {
        HttpServletRequest req = webRequest.getNativeRequest(HttpServletRequest.class);
        SimActor actor = sessions.current(req == null ? null : HttpSessionAttributes.reading(req)).orElseThrow(
                () -> new ApiException(HttpStatus.UNAUTHORIZED, "sim_unauthenticated", "Not authenticated"));
        sessions.requireStaff(actor); // legacy requireOperator(): portal accounts can't use staff APIs
        return actor;
    }
}
