package io.mrta.simulator.config;

import io.mrta.simulator.environments.EnvironmentScopeInterceptor;
import io.mrta.simulator.simidentity.SimActorArgumentResolver;
import java.util.List;
import org.springframework.context.annotation.Configuration;
import org.springframework.web.method.support.HandlerMethodArgumentResolver;
import org.springframework.web.servlet.config.annotation.InterceptorRegistry;
import org.springframework.web.servlet.config.annotation.WebMvcConfigurer;

@Configuration(proxyBeanMethods = false)
class WebConfig implements WebMvcConfigurer {

    private final EnvironmentScopeInterceptor environmentScope;
    private final SimActorArgumentResolver simActorResolver;
    private final io.mrta.simulator.simidentity.PortalActorArgumentResolver portalActorResolver;

    WebConfig(EnvironmentScopeInterceptor environmentScope, SimActorArgumentResolver simActorResolver,
            io.mrta.simulator.simidentity.PortalActorArgumentResolver portalActorResolver) {
        this.environmentScope = environmentScope;
        this.simActorResolver = simActorResolver;
        this.portalActorResolver = portalActorResolver;
    }

    @Override
    public void addInterceptors(InterceptorRegistry registry) {
        // Environment-scoped resources use the {environmentId} path variable. Endpoints
        // about the environment itself (status, retry) use {id} and are not gated on READY.
        registry.addInterceptor(environmentScope).addPathPatterns("/api/v1/environments/*/**");
    }

    @Override
    public void addArgumentResolvers(List<HandlerMethodArgumentResolver> resolvers) {
        resolvers.add(simActorResolver);
        resolvers.add(portalActorResolver);
    }

    /** After the Spring Security chain (order -100), so sign-in and CSRF are checked on the original request. */
    @org.springframework.context.annotation.Bean
    org.springframework.boot.web.servlet.FilterRegistrationBean<SimCompatForwardFilter> simCompatForwardFilter() {
        var reg = new org.springframework.boot.web.servlet.FilterRegistrationBean<>(new SimCompatForwardFilter());
        reg.addUrlPatterns("/api/v1/sim/*");
        reg.setOrder(0);
        return reg;
    }

    /** Between Spring Security (-100) and the compat forward (0): wraps the forwarded handler too. */
    @org.springframework.context.annotation.Bean
    org.springframework.boot.web.servlet.FilterRegistrationBean<MutationSweepFilter> mutationSweepFilter(
            java.util.List<io.mrta.simulator.common.tenancy.MutationSweep> sweeps) {
        var reg = new org.springframework.boot.web.servlet.FilterRegistrationBean<>(new MutationSweepFilter(sweeps));
        reg.addUrlPatterns("/api/v1/*");
        reg.setOrder(-50);
        return reg;
    }
}
