package io.mrta.simulator.common.api;

import org.springframework.core.MethodParameter;
import org.springframework.http.MediaType;
import org.springframework.http.ProblemDetail;
import org.springframework.http.converter.HttpMessageConverter;
import org.springframework.http.server.ServerHttpRequest;
import org.springframework.http.server.ServerHttpResponse;
import org.springframework.web.bind.annotation.RestControllerAdvice;
import org.springframework.web.servlet.mvc.method.annotation.ResponseBodyAdvice;

/**
 * Every error is an RFC 9457 problem; it also carries {@code error} (= detail), the field the
 * legacy frontend reads ({@code res.json().error}), so the existing UI shows Spring's messages unchanged.
 */
@RestControllerAdvice
public class LegacyErrorFieldAdvice implements ResponseBodyAdvice<Object> {

    @Override
    public boolean supports(MethodParameter returnType, Class<? extends HttpMessageConverter<?>> converterType) {
        return true;
    }

    @Override
    public Object beforeBodyWrite(Object body, MethodParameter returnType, MediaType contentType,
            Class<? extends HttpMessageConverter<?>> converterType, ServerHttpRequest request, ServerHttpResponse response) {
        if (body instanceof ProblemDetail pd) {
            withErrorField(pd);
        }
        return body;
    }

    public static ProblemDetail withErrorField(ProblemDetail pd) {
        if (pd.getProperties() == null || !pd.getProperties().containsKey("error")) {
            pd.setProperty("error", pd.getDetail() != null ? pd.getDetail() : pd.getTitle());
        }
        return pd;
    }
}
