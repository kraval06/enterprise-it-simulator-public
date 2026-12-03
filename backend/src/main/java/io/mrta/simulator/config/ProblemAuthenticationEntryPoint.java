package io.mrta.simulator.config;

import io.mrta.simulator.common.api.ProblemResponses;
import jakarta.servlet.http.HttpServletRequest;
import jakarta.servlet.http.HttpServletResponse;
import java.io.IOException;
import org.springframework.http.HttpStatus;
import org.springframework.security.core.AuthenticationException;
import org.springframework.security.web.AuthenticationEntryPoint;

/** 401 as a problem document (code {@code platform_unauthenticated}): the frontend sends the user to the platform sign-in. */
class ProblemAuthenticationEntryPoint implements AuthenticationEntryPoint {

    @Override
    public void commence(HttpServletRequest request, HttpServletResponse response, AuthenticationException e) throws IOException {
        ProblemResponses.write(response, HttpStatus.UNAUTHORIZED, "platform_unauthenticated", "Sign in to the training platform first");
    }
}
