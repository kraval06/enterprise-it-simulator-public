package io.mrta.simulator.common.json;

import java.util.Collection;
import java.util.function.Function;
import org.springframework.stereotype.Component;
import tools.jackson.databind.json.JsonMapper;
import tools.jackson.databind.node.ArrayNode;
import tools.jackson.databind.node.ObjectNode;

/**
 * Builds legacy-shaped JSON from entities the way Prisma's {@code include}/{@code select}
 * shapes it: an entity becomes an object of its scalar fields; relations are added explicitly.
 * Uses the application's JsonMapper, so dates are formatted like the legacy API.
 */
@Component
public class ApiJson {

    private final JsonMapper mapper;

    public ApiJson(JsonMapper mapper) {
        this.mapper = mapper;
    }

    /** All scalar fields (Prisma's default row). */
    public ObjectNode row(Object entity) {
        return mapper.valueToTree(entity);
    }

    /** Only the named fields (Prisma's {@code select}). */
    public ObjectNode pick(Object entity, String... fields) {
        ObjectNode all = row(entity);
        ObjectNode out = mapper.createObjectNode();
        for (String f : fields) {
            out.set(f, all.get(f));
        }
        return out;
    }

    public <T> ArrayNode array(Collection<T> items, Function<T, ? extends tools.jackson.databind.JsonNode> each) {
        ArrayNode a = mapper.createArrayNode();
        items.forEach(i -> a.add(each.apply(i)));
        return a;
    }

    public ObjectNode object() {
        return mapper.createObjectNode();
    }

    public ArrayNode arrayNode() {
        return mapper.createArrayNode();
    }

    public JsonMapper mapper() {
        return mapper;
    }
}
