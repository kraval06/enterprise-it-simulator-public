package io.mrta.simulator.common.json;

import java.time.Instant;
import java.time.ZoneOffset;
import java.time.format.DateTimeFormatter;
import org.springframework.context.annotation.Bean;
import org.springframework.context.annotation.Configuration;
import tools.jackson.core.JsonGenerator;
import tools.jackson.databind.SerializationContext;
import tools.jackson.databind.ValueSerializer;
import tools.jackson.databind.module.SimpleModule;

/** API JSON conventions shared with the legacy backend. */
@Configuration
public class JsonConfig {

    /** Exactly JavaScript's Date.prototype.toISOString(): UTC, always three fractional digits. */
    public static final DateTimeFormatter JS_ISO = DateTimeFormatter.ofPattern("yyyy-MM-dd'T'HH:mm:ss.SSS'Z'").withZone(ZoneOffset.UTC);

    @Bean
    SimpleModule legacyCompatibleJson() {
        SimpleModule m = new SimpleModule("mrta-legacy-json");
        m.addSerializer(Instant.class, new ValueSerializer<Instant>() {
            @Override
            public void serialize(Instant value, JsonGenerator gen, SerializationContext ctxt) {
                gen.writeString(JS_ISO.format(value));
            }
        });
        return m;
    }
}
