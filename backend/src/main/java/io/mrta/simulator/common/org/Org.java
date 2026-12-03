package io.mrta.simulator.common.org;

import io.mrta.simulator.organization.OrganizationService.OrgConfig;
import java.util.Arrays;
import java.util.LinkedHashSet;
import java.util.List;
import java.util.stream.Collectors;

/** Port of the identifier builders in src/lib/org.ts, for one organization identity. */
public record Org(OrgConfig o) {

    /** The product's name, the same for every organization ({@link io.mrta.simulator.common.Product}). */
    public String appTitle() {
        return io.mrta.simulator.common.Product.NAME;
    }

    public String emailFor(String username) {
        return username + "@" + o.emailDomain();
    }

    public String upnFor(String username) {
        return emailFor(username);
    }

    /** "DC=corp,DC=mrta,DC=test". */
    public static String dcComponents(String adDomain) {
        return Arrays.stream(adDomain.split("\\.", -1)).map(p -> "DC=" + p).collect(Collectors.joining(","));
    }

    /** "CN=Jane Doe,OU=Finance,DC=corp,DC=mrta,DC=test". */
    public String distinguishedName(String cn, String ou) {
        return "CN=" + cn + ",OU=" + ou + "," + dcComponents(o.adDomain());
    }

    /** "corp.mrta.test/Finance". */
    public String ouPath(String... names) {
        return o.adDomain() + (names.length == 0 ? "" : "/" + String.join("/", names));
    }

    /** srv("FS01") → "MRTA-FS01". */
    public String srv(String role) {
        return o.hostnamePrefix() + "-" + role;
    }

    /** "mrta-dns01.corp.mrta.test". */
    public String fqdn(String host) {
        return host.toLowerCase(java.util.Locale.ROOT) + "." + o.adDomain();
    }

    public String corpSsid() {
        return o.hostnamePrefix() + "-Corp";
    }

    private static final String HQ_SUFFIX = " Headquarters - Downtown Campus";
    /** Earlier wording of the headquarters site; data created before the rebrand still uses it. */
    private static final List<String> FORMER_HQ_SUFFIXES = List.of(" Headquarters - Downtown Transit Center");

    public String headquarters() {
        return o.shortName() + HQ_SUFFIX;
    }

    /** src/lib/org.ts siteAliases: every spelling a site has had, for matching office locations. */
    public static List<String> siteAliases(String site) {
        if (!site.endsWith(HQ_SUFFIX)) return List.of(site);
        String stem = site.substring(0, site.length() - HQ_SUFFIX.length());
        List<String> all = new java.util.ArrayList<>(List.of(site));
        FORMER_HQ_SUFFIXES.forEach(s -> all.add(stem + s));
        return List.copyOf(all);
    }

    public List<String> allHostnamePrefixes() {
        LinkedHashSet<String> s = new LinkedHashSet<>();
        s.add(o.hostnamePrefix());
        o.former().forEach(f -> s.add(f.hostnamePrefix()));
        return List.copyOf(s);
    }

    public List<String> allShortNames() {
        LinkedHashSet<String> s = new LinkedHashSet<>();
        s.add(o.shortName());
        o.former().forEach(f -> s.add(f.shortName()));
        return List.copyOf(s);
    }

    public static final List<String> SERVER_ROLES = List.of("DC01", "DC02", "DNS01", "DNS02", "DHCP01", "FS01", "FS02", "APP01", "APP02", "VPN-GW01");
    public static final String ADMIN_WORKSTATION_ROLE = "ADMIN01";
    public static final int MAX_HOSTNAME_LENGTH = 15;
}
