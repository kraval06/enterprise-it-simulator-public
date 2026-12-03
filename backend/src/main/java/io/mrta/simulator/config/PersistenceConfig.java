package io.mrta.simulator.config;

import io.mrta.simulator.common.tenancy.EnvironmentAwareTransactionManager;
import jakarta.persistence.EntityManagerFactory;
import java.time.Duration;
import org.springframework.beans.factory.annotation.Value;
import org.springframework.context.annotation.Bean;
import org.springframework.context.annotation.Configuration;
import org.springframework.transaction.PlatformTransactionManager;

@Configuration(proxyBeanMethods = false)
class PersistenceConfig {

    /**
     * Replaces Boot's default JPA transaction manager (same bean name). Outermost transactions are limited to the pool
     * size minus {@code mrta.db.nested-reserve} connections, kept for nested REQUIRES_NEW transactions
     * (see {@link EnvironmentAwareTransactionManager}).
     */
    @Bean
    PlatformTransactionManager transactionManager(EntityManagerFactory emf, @Value("${spring.datasource.hikari.maximum-pool-size:10}") int pool,
            @Value("${mrta.db.nested-reserve:2}") int reserve, @Value("${mrta.db.transaction-wait:PT30S}") Duration wait) {
        return new EnvironmentAwareTransactionManager(emf, Math.max(1, pool - reserve), wait);
    }
}
