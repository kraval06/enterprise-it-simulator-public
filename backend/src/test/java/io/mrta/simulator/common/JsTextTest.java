package io.mrta.simulator.common;

import static org.assertj.core.api.Assertions.assertThat;

import io.mrta.simulator.common.text.JsText;
import java.io.InputStream;
import org.junit.jupiter.api.Test;
import tools.jackson.databind.JsonNode;
import tools.jackson.databind.json.JsonMapper;

/** localeCompare matches Node's (pairs recorded from node -e). */
class JsTextTest {

    @Test
    void localeCompareMatchesNode() throws Exception {
        JsonNode pairs;
        try (InputStream in = getClass().getResourceAsStream("/legacy/locale-compare.json")) {
            pairs = JsonMapper.builder().build().readTree(in);
        }
        for (JsonNode p : pairs) {
            assertThat(Integer.signum(JsText.localeCompare(p.get(0).asString(), p.get(1).asString()))).as(p.toString()).isEqualTo(p.get(2).asInt());
        }
    }
}
