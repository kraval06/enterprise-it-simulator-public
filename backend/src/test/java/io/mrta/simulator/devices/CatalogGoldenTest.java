package io.mrta.simulator.devices;

import static org.assertj.core.api.Assertions.assertThat;

import io.mrta.simulator.common.org.Catalogs;
import io.mrta.simulator.organization.OrganizationService.OrgConfig;
import java.io.InputStream;
import java.util.ArrayList;
import java.util.List;
import org.junit.jupiter.api.BeforeAll;
import org.junit.jupiter.api.Test;
import tools.jackson.databind.JsonNode;
import tools.jackson.databind.json.JsonMapper;

/**
 * The Java ports of the legacy catalog functions (hardwareProfiles.ts, driverCatalog.ts) give the
 * same results as the TypeScript originals, recorded by scripts/migration/export-catalogs.ts.
 */
class CatalogGoldenTest {

    static final JsonMapper JSON = JsonMapper.builder().build();
    static JsonNode catalogs;
    static JsonNode goldens;

    @BeforeAll
    static void load() throws Exception {
        catalogs = new Catalogs(null).forOrg(new OrgConfig("Metro Regional Transit Authority", "MRTA", "corp.mrta.test", "corp.mrta.test", "MRTA",
                "MRTA IT Service Desk", "MRTA IT Self-Service", 0, List.of()));
        try (InputStream in = CatalogGoldenTest.class.getResourceAsStream("/legacy/catalog-goldens.json")) {
            goldens = JSON.readTree(in);
        }
    }

    @Test
    void componentsMatchLegacy() {
        for (JsonNode g : goldens.path("components")) {
            JsonNode profile = HardwareCatalog.profileFor(catalogs, g.path("model").asString(), "WINDOWS_LAPTOP");
            JsonNode actual = JSON.valueToTree(HardwareCatalog.componentsFor(profile, g.path("deviceId").asString(), 16, 512));
            // Compared as text: JSON numbers have no int/long distinction.
            assertThat(actual.toString()).as(g.path("model").asString() + " / " + g.path("deviceId").asString()).isEqualTo(g.path("components").toString());
        }
    }

    @Test
    void pnpRowsMatchLegacy() {
        for (JsonNode g : goldens.path("pnp")) {
            JsonNode profile = HardwareCatalog.profileFor(catalogs, g.path("model").asString(), "WINDOWS_LAPTOP");
            assertThat((JsonNode) JSON.valueToTree(HardwareCatalog.pnpFor(profile))).as(g.path("model").asString()).isEqualTo(g.path("rows"));
        }
    }

    @Test
    void modelsWithoutPartMatchLegacy() {
        for (var e : goldens.path("modelsWithoutPart").properties()) {
            assertThat((JsonNode) JSON.valueToTree(HardwareCatalog.modelsWithoutPart(catalogs, e.getKey()))).as(e.getKey()).isEqualTo(e.getValue());
        }
    }

    @Test
    void driverStoreMatchesLegacy() {
        for (JsonNode g : goldens.path("driverPackages")) {
            JsonNode actual = JSON.valueToTree(DriverCatalog.packagesFor(catalogs, g.path("instanceId").asString(), g.path("deviceClass").asString()));
            assertThat(actual).as(g.path("instanceId").asString()).isEqualTo(g.path("packages"));
        }
        for (JsonNode g : goldens.path("newerGood")) {
            JsonNode v = DriverCatalog.newerGoodVersion(catalogs, g.path("instanceId").asString(), g.path("current").asString());
            assertThat(v == null ? null : v.path("version").asString()).as(g.toString()).isEqualTo(g.path("newer").isNull() ? null : g.path("newer").asString());
        }
    }

    @Test
    void requiredUpdatesMatchLegacy() {
        List<String> kbs = new ArrayList<>();
        WindowsUpdateCatalog.required(catalogs).forEach(u -> kbs.add(u.path("kb").asString()));
        assertThat((JsonNode) JSON.valueToTree(kbs)).isEqualTo(goldens.path("requiredUpdates"));
    }
}
