package io.mrta.simulator.organization;

import static org.assertj.core.api.Assertions.assertThat;

import io.mrta.simulator.common.Product;
import io.mrta.simulator.common.org.Org;
import io.mrta.simulator.common.tenancy.Db;
import io.mrta.simulator.common.tenancy.EnvironmentContext;
import io.mrta.simulator.environments.EnvironmentKind;
import io.mrta.simulator.environments.EnvironmentStatus;
import io.mrta.simulator.environments.ProvisioningService;
import io.mrta.simulator.environments.TrainingEnvironment;
import io.mrta.simulator.environments.TrainingEnvironmentRepository;
import io.mrta.simulator.organization.OrganizationService.OrgConfig;
import io.mrta.simulator.platform.account.PlatformAccount;
import io.mrta.simulator.platform.account.PlatformAccountRepository;
import io.mrta.simulator.platform.account.PlatformRole;
import io.mrta.simulator.scenarios.ScenarioSupport;
import io.mrta.simulator.support.BaselineFixture;
import io.mrta.simulator.support.PostgresIntegrationTest;
import java.util.UUID;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.jdbc.core.simple.JdbcClient;
import org.springframework.transaction.support.TransactionTemplate;

/**
 * The rebrand: new environments get the neutral fictional Northstar Technologies, environments that already have an
 * identity (the developer environment, anything created before the rebrand) keep it, and data that still uses the
 * pre-rebrand app and site names keeps working.
 */
class BrandDefaultsIT extends PostgresIntegrationTest {

    @Autowired
    ProvisioningService provisioning;

    @Autowired
    TrainingEnvironmentRepository environments;

    @Autowired
    PlatformAccountRepository accounts;

    @Autowired
    OrganizationService organizations;

    @Autowired
    Db db;

    @Autowired
    JdbcClient jdbc;

    @Autowired
    TransactionTemplate tx;

    UUID owner;

    @BeforeEach
    void setUp() {
        BaselineFixture.ensureInstalled(jdbc, tx);
        owner = accounts.save(new PlatformAccount("brand-" + UUID.randomUUID() + "@example.test", "B", "{noop}x", PlatformRole.TRAINEE)).getId();
    }

    private UUID provisioned() {
        UUID env = tx.execute(s -> environments.save(new TrainingEnvironment(EnvironmentKind.TRAINEE, owner, "brand")).getId());
        assertThat(provisioning.provision(env).getStatus()).isEqualTo(EnvironmentStatus.READY);
        return env;
    }

    private OrgConfig org(UUID env) {
        try (var scope = EnvironmentContext.enter(env)) {
            return organizations.load();
        }
    }

    @Test
    void theProductNameIsFixedAndSeparateFromTheOrganization() {
        assertThat(Product.NAME).isEqualTo("Enterprise IT Simulator");
        assertThat(Product.TAGLINE).startsWith("An interactive enterprise IT training platform");
        assertThat(new Org(OrganizationService.DEFAULT_ORG).appTitle()).isEqualTo(Product.NAME);
    }

    @Test
    void aNewEnvironmentWithoutItsOwnIdentityIsNorthstar() {
        OrgConfig o = org(provisioned());
        assertThat(o.name()).isEqualTo("Northstar Technologies");
        assertThat(o.shortName()).isEqualTo("Northstar");
        assertThat(o.emailDomain()).isEqualTo("corp.northstar.test");
        assertThat(o.adDomain()).isEqualTo("corp.northstar.test");
        assertThat(o.hostnamePrefix()).isEqualTo("NST");
        Org helpers = new Org(o);
        assertThat(helpers.emailFor("jdoe")).isEqualTo("jdoe@corp.northstar.test");
        assertThat(helpers.srv("FS01")).isEqualTo("NST-FS01");
        assertThat(helpers.headquarters()).isEqualTo("Northstar Headquarters - Downtown Campus").doesNotContain("Transit");
    }

    @Test
    void anEnvironmentThatAlreadyHasAnIdentityKeepsIt() {
        UUID env = provisioned();
        try (var scope = EnvironmentContext.enter(env)) {
            tx.executeWithoutResult(s -> jdbc.sql("""
                    INSERT INTO organization_settings (environment_id, id, name, short_name, email_domain, ad_domain, hostname_prefix, service_desk_name, portal_name)
                    VALUES (?, 'org', 'Metro Regional Transit Authority', 'MRTA', 'corp.mrta.test', 'corp.mrta.test', 'MRTA', 'MRTA IT Service Desk', 'MRTA IT Self-Service')""")
                    .param(env).update());
        }
        assertThat(org(env).shortName()).isEqualTo("MRTA");
        assertThat(new Org(org(env)).appTitle()).isEqualTo(Product.NAME);
    }

    @Test
    void preRebrandAppAndSiteNamesStillMatch() {
        UUID env = provisioned();
        try (var scope = EnvironmentContext.enter(env)) {
            String current = tx.execute(s -> ScenarioSupport.lobAppName(db, ScenarioSupport.DISPATCH_APP));
            assertThat(current).isEqualTo("FieldOps Dispatch");
            tx.executeWithoutResult(s -> jdbc.sql("""
                    INSERT INTO enterprise_app (environment_id, id, name, publisher, sso_mode) VALUES (?, 'app-old', 'TransitOps Dispatch', 'MRTA (line-of-business)', 'OIDC')""")
                    .param(env).update());
            String former = tx.execute(s -> ScenarioSupport.lobAppName(db, ScenarioSupport.DISPATCH_APP));
            assertThat(former).isEqualTo("TransitOps Dispatch");
        }
        assertThat(Org.siteAliases("MRTA Headquarters - Downtown Campus"))
                .containsExactly("MRTA Headquarters - Downtown Campus", "MRTA Headquarters - Downtown Transit Center");
        assertThat(Org.siteAliases("North Yard Operations Facility")).containsExactly("North Yard Operations Facility");
    }
}
