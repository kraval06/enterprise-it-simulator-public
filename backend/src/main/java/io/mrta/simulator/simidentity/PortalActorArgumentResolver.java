package io.mrta.simulator.simidentity;

import io.mrta.simulator.common.api.ApiException;
import io.mrta.simulator.portal.PortalSignInService;
import jakarta.servlet.http.HttpServletRequest;
import org.springframework.core.MethodParameter;
import org.springframework.http.HttpStatus;
import org.springframework.stereotype.Component;
import org.springframework.web.bind.support.WebDataBinderFactory;
import org.springframework.web.context.request.NativeWebRequest;
import org.springframework.web.method.support.HandlerMethodArgumentResolver;
import org.springframework.web.method.support.ModelAndViewContainer;

/**
 * Legacy requireEmployee(): the signed-in account must be an EMPLOYEE login whose AD/Entra account can still sign in
 * and whose sessions weren't revoked after this sign-in, otherwise the sign-in ends (401). Staff get 403. Until a
 * required password change is done, only routes marked {@link AllowPendingPasswordChange} are allowed.
 */
@Component
public class PortalActorArgumentResolver implements HandlerMethodArgumentResolver {

    private final SimSessionService sessions;
    private final PortalSignInService portal;

    public PortalActorArgumentResolver(SimSessionService sessions, PortalSignInService portal) {
        this.sessions = sessions;
        this.portal = portal;
    }

    @Override
    public boolean supportsParameter(MethodParameter parameter) {
        return parameter.getParameterType() == PortalActor.class;
    }

    @Override
    public Object resolveArgument(MethodParameter parameter, ModelAndViewContainer mav, NativeWebRequest webRequest, WebDataBinderFactory binderFactory) {
        HttpServletRequest req = webRequest.getNativeRequest(HttpServletRequest.class);
        SessionAttributes session = req == null ? null : HttpSessionAttributes.reading(req);
        SimSessionService.Signed signed = sessions.currentSigned(session)
                .orElseThrow(() -> new ApiException(HttpStatus.UNAUTHORIZED, "sim_unauthenticated", "Not authenticated"));
        PortalSignInService.Check check = portal.check(signed.actor(), signed.signedInAt());
        if (check.staff()) throw ApiException.forbidden("The self-service portal is for employee accounts; staff use the desktop.");
        if (check.denial() != null) {
            sessions.signOut(session);
            throw new ApiException(HttpStatus.UNAUTHORIZED, "portal_session_ended", check.denial());
        }
        if (check.mustChangePassword() && !parameter.hasParameterAnnotation(AllowPendingPasswordChange.class))
            throw ApiException.forbidden("You must change your password before continuing.");
        return new PortalActor(signed.actor(), check.employee(), check.mustChangePassword(), signed.signedInAt());
    }
}
