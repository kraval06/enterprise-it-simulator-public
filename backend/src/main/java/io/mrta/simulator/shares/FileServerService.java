package io.mrta.simulator.shares;

import io.mrta.simulator.common.tenancy.Db;
import io.mrta.simulator.domain.model.Device;
import io.mrta.simulator.domain.model.Employee;
import io.mrta.simulator.domain.model.FileShare;
import io.mrta.simulator.domain.model.FolderPermission;
import io.mrta.simulator.domain.model.InfraService;
import io.mrta.simulator.domain.model.NetworkResource;
import io.mrta.simulator.domain.model.NtfsPermission;
import io.mrta.simulator.domain.model.SecurityGroup;
import io.mrta.simulator.domain.model.ShareItem;
import io.mrta.simulator.infra.InfrastructureService;
import io.mrta.simulator.infra.Topology;
import io.mrta.simulator.organization.OrganizationService;
import io.mrta.simulator.organization.OrganizationService.OrgConfig;
import io.mrta.simulator.shares.ShareAccessService.EffectiveAccess;
import java.nio.charset.StandardCharsets;
import java.time.Instant;
import java.util.ArrayList;
import java.util.HashMap;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.function.Function;
import java.util.regex.Matcher;
import java.util.regex.Pattern;
import org.springframework.stereotype.Service;
import org.springframework.transaction.annotation.Transactional;

/** Port of fileServerService.ts: the file server as a Windows client experiences it (see the legacy file comment). */
@Service
@Transactional(noRollbackFor = {FsError.class, DriveError.class, io.mrta.simulator.common.api.ApiException.class})
public class FileServerService {

    /** The corporate DNS pair (resolutionValidator.CORPORATE_DNS). */
    public static final String CORPORATE_DNS = "10.10.1.10,10.10.1.11";
    private static final double GB = Math.pow(1024, 3);
    private static final Pattern UNC = Pattern.compile("^\\\\\\\\([^\\\\]+)\\\\([^\\\\]+)(?:\\\\(.*))?$", Pattern.DOTALL);
    private static final Pattern INVALID_NAME = Pattern.compile("[\\\\/:*?\"<>|]");
    private static final Pattern IPV4 = Pattern.compile("^\\d+\\.\\d+\\.\\d+\\.\\d+$");

    /** Who is asking, and from where. A null device means the data center (admin consoles). */
    public record FsClient(String employeeId, String userName, String deviceId, String actorName) {
        public FsClient(String employeeId, String userName, String deviceId) {
            this(employeeId, userName, deviceId, null);
        }
    }

    public record ParsedUnc(String host, String share, List<String> parts) {
    }

    public record ClientInfo(String deviceId, String hostname, boolean online, boolean dnsOk, boolean domainJoined, String location) {
    }

    public record Connection(ParsedUnc unc, NetworkResource server, FileShare share, ClientInfo client) {
    }

    record Walk(List<ShareItem> chain, ShareItem target, String missing) {
    }

    private final Db db;
    private final InfrastructureService infra;
    private final ShareAccessService access;
    private final ShareAccessLogWriter logs;
    private final OrganizationService organizations;

    public FileServerService(Db db, InfrastructureService infra, ShareAccessService access, ShareAccessLogWriter logs, OrganizationService organizations) {
        this.db = db;
        this.infra = infra;
        this.access = access;
        this.logs = logs;
        this.organizations = organizations;
    }

    public static ParsedUnc parseUnc(String path) {
        String p = path.strip().replace('/', '\\');
        Matcher m = UNC.matcher(p);
        if (!m.matches()) return null;
        List<String> parts = new ArrayList<>();
        if (m.group(3) != null) for (String x : m.group(3).split("\\\\", -1)) if (!x.isEmpty()) parts.add(x);
        return new ParsedUnc(m.group(1), m.group(2), parts);
    }

    public static String joinUnc(String host, String share, List<String> parts) {
        List<String> all = new ArrayList<>(List.of(host, share));
        all.addAll(parts);
        return "\\\\" + String.join("\\", all);
    }

    public static String assertValidName(String name) {
        String n = name.strip();
        if (n.isEmpty() || INVALID_NAME.matcher(n).find() || n.equals(".") || n.equals("..") || n.length() > 200) {
            throw new FsError("INVALID_NAME", "The filename, directory name, or volume label syntax is incorrect: \"" + name + "\". Names can't contain \\ / : * ? \" < > |");
        }
        return n;
    }

    private String shortHost(String host) {
        OrgConfig o = organizations.load();
        String h = host.toLowerCase(Locale.ROOT);
        List<String> domains = new ArrayList<>(List.of(o.adDomain()));
        o.former().forEach(f -> domains.add(f.adDomain()));
        for (String d : domains) {
            if (h.endsWith("." + d.toLowerCase(Locale.ROOT))) return host.substring(0, host.length() - d.length() - 1);
        }
        return host;
    }

    /** Loaded once per operation (legacy loadEnv). */
    public final class Env {
        final Topology topo;
        final boolean dnsDown;
        final List<NetworkResource> resources;
        final Map<String, List<InfraService>> services = new HashMap<>();

        Env() {
            this.topo = infra.loadTopology();
            this.dnsDown = infra.outageState().dnsDown();
            this.resources = db.list("select r from NetworkResource r where r.environmentId = :env order by r.id", NetworkResource.class);
            for (InfraService s : db.list("select s from InfraService s where s.environmentId = :env order by s.name, s.id", InfraService.class)) {
                services.computeIfAbsent(s.getResourceId(), k -> new ArrayList<>()).add(s);
            }
        }

        boolean smbHealthy(NetworkResource r) {
            InfraService s = services.getOrDefault(r.getId(), List.of()).stream().filter(x -> "LanmanServer".equals(x.getName())).findFirst().orElse(null);
            return s == null || ("Running".equals(s.getStatus()) && s.getBlocker() == null);
        }
    }

    public Env loadEnv() {
        db.flush();
        return new Env();
    }

    ClientInfo clientInfo(FsClient client) {
        if (client.deviceId() == null) return new ClientInfo(null, null, true, true, true, null);
        Device d = db.find(Device.class, client.deviceId());
        if (d == null) return new ClientInfo(null, null, false, false, false, null);
        Employee e = db.find(Employee.class, d.getAssignedEmployeeId());
        return new ClientInfo(d.getId(), d.getHostname(), "ONLINE".equals(d.getOnlineStatus()), d.getDnsServers().replaceAll("\\s", "").equals(CORPORATE_DNS),
                d.isDomainJoined(), e == null ? null : e.getOfficeLocation());
    }

    /** Steps 1–4: which server and share the path reaches from this client. */
    public Connection connect(String path, FsClient client) {
        return connect(path, client, null);
    }

    public Connection connect(String path, FsClient client, Env env) {
        ParsedUnc unc = parseUnc(path);
        if (unc == null) throw new FsError("BAD_PATH", "\"" + path + "\" isn't a network path. Use \\\\server\\share.");
        Env e = env != null ? env : loadEnv();
        ClientInfo c = clientInfo(client);
        if (!c.online()) throw new FsError("PATH_NOT_FOUND", FsError.PATH_NOT_FOUND, (c.hostname() != null ? c.hostname() : "The computer") + " has no working network connection.");
        NetworkResource server;
        if (IPV4.matcher(unc.host()).matches()) {
            server = e.resources.stream().filter(r -> unc.host().equals(r.getIpAddress()) && "FILE_SERVER".equals(r.getType())).findFirst()
                    .orElse(e.resources.stream().filter(r -> unc.host().equals(r.getIpAddress())).findFirst().orElse(null));
            if (server == null) throw new FsError("PATH_NOT_FOUND", FsError.PATH_NOT_FOUND, "Nothing answers at " + unc.host() + ".");
        } else {
            String name = shortHost(unc.host());
            if (!c.dnsOk()) throw new FsError("PATH_NOT_FOUND", FsError.PATH_NOT_FOUND, c.hostname() + " isn't using the corporate DNS servers, so it can't resolve " + name + ".");
            if (e.dnsDown) throw new FsError("PATH_NOT_FOUND", FsError.PATH_NOT_FOUND, "DNS is down: " + name + " can't be resolved.");
            NetworkResource named = e.resources.stream().filter(r -> r.getName().equalsIgnoreCase(name)).findFirst().orElse(null);
            if (named == null) throw new FsError("PATH_NOT_FOUND", FsError.PATH_NOT_FOUND, "There is no DNS record for " + name + ".");
            String ip = named.getDnsRecordIp() != null ? named.getDnsRecordIp() : named.getIpAddress();
            server = e.resources.stream().filter(r -> ip.equals(r.getIpAddress()) && r.getType().equals(named.getType())).findFirst()
                    .orElse(e.resources.stream().filter(r -> ip.equals(r.getIpAddress())).findFirst().orElse(null));
            if (server == null) throw new FsError("PATH_NOT_FOUND", FsError.PATH_NOT_FOUND, name + " resolves to " + ip + ", but no server answers at that address (stale DNS A record).");
        }
        Topology.PathResult route = c.deviceId() != null ? e.topo.fromSite(c.location(), server.getName()) : e.topo.fromProbe(server.getName());
        if (!route.ok()) throw new FsError("PATH_NOT_FOUND", FsError.PATH_NOT_FOUND, "No route to " + server.getName() + ": "
                + (route.reason() != null ? route.reason() : route.brokenAt() + " is down") + ".");
        if ("Offline".equals(server.getStatus())) throw new FsError("PATH_NOT_FOUND", FsError.PATH_NOT_FOUND, server.getName() + " is offline.");
        if (!e.smbHealthy(server)) throw new FsError("PATH_NOT_FOUND", FsError.PATH_NOT_FOUND, "The Server (SMB) service on " + server.getName() + " isn't running.");
        String serverName = server.getName();
        List<FileShare> onServer = db.list("select s from FileShare s where s.environmentId = :env and s.server = :srv order by s.id", FileShare.class, "srv", serverName);
        FileShare share = onServer.stream().filter(s -> s.getName().equals(unc.share())).findFirst()
                .orElse(onServer.stream().filter(s -> s.getName().equalsIgnoreCase(unc.share())).findFirst().orElse(null));
        if (share == null) throw new FsError("NAME_NOT_FOUND", FsError.NAME_NOT_FOUND, serverName + " has no share named \"" + unc.share() + "\".");
        if (!share.isEnabled()) throw new FsError("NAME_NOT_FOUND", FsError.NAME_NOT_FOUND, "The share " + share.getName() + " on " + serverName + " is disabled (not shared).");
        return new Connection(unc, server, share, c);
    }

    /** Children of a folder (null = share root), in SQLite's (shareId, parentId) index order: rowid. */
    public List<ShareItem> children(String shareId, String parentId) {
        return parentId == null
                ? db.list("select i from ShareItem i where i.environmentId = :env and i.shareId = :s and i.parentId is null order by i.id", ShareItem.class, "s", shareId)
                : db.list("select i from ShareItem i where i.environmentId = :env and i.shareId = :s and i.parentId = :p order by i.id", ShareItem.class, "s", shareId, "p", parentId);
    }

    Walk walk(String shareId, List<String> parts) {
        List<ShareItem> chain = new ArrayList<>();
        String parentId = null;
        ShareItem target = null;
        for (int i = 0; i < parts.size(); i++) {
            String part = parts.get(i);
            ShareItem hit = children(shareId, parentId).stream().filter(s -> s.getName().equalsIgnoreCase(part)).findFirst().orElse(null);
            if (hit == null) return new Walk(chain, null, String.join("\\", parts.subList(0, i + 1)));
            if (i < parts.size() - 1 && !hit.isIsFolder()) return new Walk(chain, null, String.join("\\", parts.subList(0, i + 2)));
            if (hit.isIsFolder()) chain.add(hit);
            target = hit;
            parentId = hit.getId();
        }
        return new Walk(chain, target, null);
    }

    EffectiveAccess accessFor(FsClient client, String shareId, List<String> folderIds) {
        if (client.employeeId() == null) return new EffectiveAccess("FULL_CONTROL", "FULL_CONTROL", "FULL_CONTROL", List.of("BUILTIN\\Administrators"), List.of());
        return access.effectiveAccessAt(client.employeeId(), shareId, folderIds, null);
    }

    private static int rank(String level) {
        return ShareAccessService.ACCESS_RANK.get(level);
    }

    private static String label(String level) {
        return ShareAccessService.ACCESS_LABEL.get(level);
    }

    static void need(String level, EffectiveAccess have, String what) {
        if (rank(have.level()) < rank(level)) {
            String why = !have.deniedBy().isEmpty() ? "denied by " + String.join(", ", have.deniedBy().stream().map(ShareAccessService.Denied::group).toList())
                    : "NONE".equals(have.level()) ? "no permission (share: " + label(have.shareLevel()) + ", NTFS: " + label(have.ntfsLevel()) + ")"
                    : "only " + label(have.level()) + " (share: " + label(have.shareLevel()) + ", NTFS: " + label(have.ntfsLevel()) + ")";
            throw new FsError("ACCESS_DENIED", FsError.ACCESS_DENIED, what + " needs " + label(level) + "; the user has " + why + ".");
        }
    }

    private static List<String> ids(List<ShareItem> items) {
        return items.stream().map(ShareItem::getId).toList();
    }

    /** Runs one operation, logging the outcome in the share's access history either way. */
    private <T> T audited(String path, FsClient client, String action, Function<Connection, T> run) {
        Connection ctx = null;
        try {
            ctx = connect(path, client);
            T out = run.apply(ctx);
            if (!"LIST".equals(action)) {
                logs.allowed(ctx.share().getId(), client.employeeId(), client.actorName() != null ? client.actorName() : client.userName(), ctx.client().hostname(), path, action);
            }
            return out;
        } catch (FsError err) {
            if (ctx != null) {
                logs.failed(ctx.share().getId(), client.employeeId(), client.actorName() != null ? client.actorName() : client.userName(), ctx.client().hostname(), path, action,
                        "ACCESS_DENIED".equals(err.code()) ? "DENIED" : "FAILED", err.detail() != null ? err.detail() : err.getMessage());
            }
            throw err;
        }
    }

    // ── capacity ──

    public record ShareUsage(String shareId, String name, double usedBytes, Integer quotaMB) {
    }

    public record VolumeUsage(String server, Double capacityGB, double systemUsedGB, double sharesUsedGB, double usedGB, Double freeGB, Double percentUsed,
            List<ShareUsage> shares) {
    }

    public VolumeUsage volumeUsage(String serverName) {
        db.flush();
        NetworkResource r = db.first("select r from NetworkResource r where r.environmentId = :env and r.name = :n", NetworkResource.class, "n", serverName).orElse(null);
        List<FileShare> shares = db.list("select s from FileShare s where s.environmentId = :env and s.server = :srv order by s.name, s.id", FileShare.class, "srv", serverName);
        Map<String, Double> sums = new HashMap<>();
        for (Object[] row : db.list("select i.shareId, sum(i.sizeBytes) from ShareItem i join FileShare s on s.environmentId = i.environmentId and s.id = i.shareId "
                + "where i.environmentId = :env and s.server = :srv group by i.shareId", Object[].class, "srv", serverName)) {
            sums.put((String) row[0], ((Number) row[1]).doubleValue());
        }
        double total = 0; // plain left-to-right addition like the JS reduce (DoubleStream.sum() compensates, giving different low bits)
        for (FileShare s : shares) total += sums.getOrDefault(s.getId(), 0d);
        double sharesUsed = total / GB;
        double system = r == null || r.getDiskSystemUsedGB() == null ? 0 : r.getDiskSystemUsedGB();
        double used = system + sharesUsed;
        Double cap = r == null ? null : r.getDiskCapacityGB();
        return new VolumeUsage(serverName, cap, system, sharesUsed, used, cap == null ? null : Math.max(0, cap - used),
                cap != null && cap != 0 ? Math.min(100, used / cap * 100) : null,
                shares.stream().map(s -> new ShareUsage(s.getId(), s.getName(), sums.getOrDefault(s.getId(), 0d), s.getQuotaMB())).toList());
    }

    void assertSpace(FileShare share, double addBytes) {
        if (addBytes <= 0) return;
        VolumeUsage v = volumeUsage(share.getServer());
        if (v.freeGB() != null && addBytes / GB > v.freeGB()) {
            throw new FsError("DISK_FULL", FsError.DISK_FULL, "The data volume on " + share.getServer() + " has " + String.format(Locale.ROOT, "%.2f", v.freeGB()) + " GB free.");
        }
        ShareUsage s = v.shares().stream().filter(x -> x.shareId().equals(share.getId())).findFirst().orElse(null);
        if (share.getQuotaMB() != null && s != null && s.usedBytes() + addBytes > share.getQuotaMB() * 1024.0 * 1024) {
            throw new FsError("DISK_FULL", FsError.DISK_FULL, "The " + share.getName() + " share is at its " + share.getQuotaMB() + " MB quota.");
        }
    }

    public record SpaceCheck(boolean ok, String reason) {
    }

    public SpaceCheck shareHasSpace(String shareId, double bytes) {
        FileShare share = db.require(FileShare.class, shareId, "File share");
        try {
            assertSpace(share, bytes);
            return new SpaceCheck(true, null);
        } catch (FsError e) {
            return new SpaceCheck(false, e.detail() != null ? e.detail() : e.getMessage());
        }
    }

    // ── reading ──

    public record FolderEntry(String id, String name, boolean isFolder, double sizeBytes, String modifiedAt, String modifiedBy) {
    }

    public record ShareRef(String id, String name, String server) {
    }

    public record FolderListing(String path, ShareRef share, String access, String accessLabel, List<FolderEntry> entries) {
    }

    public FolderListing listFolder(String path, FsClient client) {
        return audited(path, client, "LIST", ctx -> {
            FileShare share = ctx.share();
            Walk w = walk(share.getId(), ctx.unc().parts());
            if (w.missing() != null) throw new FsError("FILE_NOT_FOUND", "The system cannot find the path specified.", w.missing() + " doesn't exist in " + share.getName() + ".");
            if (w.target() != null && !w.target().isIsFolder()) throw new FsError("BAD_PATH", "The directory name is invalid.");
            EffectiveAccess a = accessFor(client, share.getId(), ids(w.chain()));
            need("READ", a, "Opening " + path);
            List<ShareItem> items = new ArrayList<>(children(share.getId(), w.target() == null ? null : w.target().getId()));
            items.sort((x, y) -> x.isIsFolder() != y.isIsFolder() ? (x.isIsFolder() ? -1 : 1) : x.getName().compareTo(y.getName()));
            return new FolderListing(path, new ShareRef(share.getId(), share.getName(), share.getServer()), a.level(), label(a.level()),
                    items.stream().map(i -> new FolderEntry(i.getId(), i.getName(), i.isIsFolder(), i.getSizeBytes(),
                            io.mrta.simulator.common.json.JsonConfig.JS_ISO.format(i.getModifiedAt()), i.getModifiedByName())).toList());
        });
    }

    public record FileContent(String name, String content, double sizeBytes, boolean binary, Instant modifiedAt, String modifiedBy) {
    }

    public FileContent readFile(String path, FsClient client) {
        return audited(path, client, "READ", ctx -> {
            Walk w = walk(ctx.share().getId(), ctx.unc().parts());
            if (w.missing() != null || w.target() == null) throw new FsError("FILE_NOT_FOUND", "The system cannot find the file specified.");
            if (w.target().isIsFolder()) throw new FsError("BAD_PATH", w.target().getName() + " is a folder.");
            need("READ", accessFor(client, ctx.share().getId(), ids(w.chain())), "Opening " + path);
            ShareItem t = w.target();
            return new FileContent(t.getName(), t.getContent(), t.getSizeBytes(), t.getContent() == null, t.getModifiedAt(), t.getModifiedByName());
        });
    }

    public record PathTest(boolean exists, String reason) {
    }

    public PathTest testPath(String path, FsClient client) {
        try {
            Connection ctx = connect(path, client);
            Walk w = walk(ctx.share().getId(), ctx.unc().parts());
            if (w.missing() != null) return new PathTest(false, w.missing() + " doesn't exist.");
            EffectiveAccess a = accessFor(client, ctx.share().getId(), ids(w.chain()));
            return "NONE".equals(a.level()) ? new PathTest(false, FsError.ACCESS_DENIED) : new PathTest(true, null);
        } catch (FsError e) {
            return new PathTest(false, e.detail() != null ? e.detail() : e.getMessage());
        }
    }

    // ── writing ──

    record Parent(Connection ctx, ShareItem parent, List<ShareItem> chain, String name) {
    }

    record At(Connection ctx, ShareItem item, List<ShareItem> parentChain) {
    }

    private Parent parentOf(String path, FsClient client) {
        Connection ctx = connect(path, client);
        List<String> parts = ctx.unc().parts();
        if (parts.isEmpty()) throw new FsError("BAD_PATH", "Choose a file or folder inside the share.");
        Walk w = walk(ctx.share().getId(), parts.subList(0, parts.size() - 1));
        if (w.missing() != null) throw new FsError("FILE_NOT_FOUND", "The system cannot find the path specified.");
        if (w.target() != null && !w.target().isIsFolder()) throw new FsError("BAD_PATH", "The directory name is invalid.");
        return new Parent(ctx, w.target(), w.chain(), parts.get(parts.size() - 1));
    }

    private At itemAt(String path, FsClient client) {
        Connection ctx = connect(path, client);
        Walk w = walk(ctx.share().getId(), ctx.unc().parts());
        if (w.missing() != null || w.target() == null) throw new FsError("FILE_NOT_FOUND", "The system cannot find the file specified.");
        List<ShareItem> parentChain = w.target().isIsFolder() ? w.chain().subList(0, w.chain().size() - 1) : w.chain();
        return new At(ctx, w.target(), parentChain);
    }

    private boolean nameTaken(String shareId, String parentId, String name, String exceptId) {
        return children(shareId, parentId).stream().anyMatch(s -> !s.getId().equals(exceptId) && s.getName().equalsIgnoreCase(name));
    }

    private static double utf8(String s) {
        return s.getBytes(StandardCharsets.UTF_8).length;
    }

    public ShareItem createItem(String folderPath, String rawName, boolean isFolder, String contentIn, FsClient client) {
        String name = assertValidName(rawName);
        String full = folderPath.replaceAll("\\\\+$", "") + "\\" + name;
        return audited(full, client, isFolder ? "CREATE_FOLDER" : "CREATE", c -> {
            Parent p = parentOf(full, client);
            FileShare share = p.ctx().share();
            need("MODIFY", accessFor(client, share.getId(), ids(p.chain())), "Creating " + name);
            if (nameTaken(share.getId(), p.parent() == null ? null : p.parent().getId(), name, null)) {
                throw new FsError("ALREADY_EXISTS", "Cannot create \"" + name + "\" because a file or folder with that name already exists.");
            }
            String content = isFolder ? null : (contentIn == null ? "" : contentIn);
            double size = content == null ? 0 : utf8(content);
            assertSpace(share, size);
            Instant now = Instant.now();
            return db.persist(new ShareItem(Db.env(), io.mrta.simulator.common.ids.Ids.newId()).setShareId(share.getId())
                    .setParentId(p.parent() == null ? null : p.parent().getId()).setName(name).setIsFolder(isFolder).setContent(content).setSizeBytes(size)
                    .setCreatedByName(client.userName()).setModifiedByName(client.userName()).setCreatedAt(now).setModifiedAt(now));
        });
    }

    public ShareItem writeFile(String path, String content, FsClient client) {
        return audited(path, client, "WRITE", c -> {
            At at = itemAt(path, client);
            ShareItem item = at.item();
            if (item.isIsFolder()) throw new FsError("BAD_PATH", item.getName() + " is a folder.");
            need("MODIFY", accessFor(client, at.ctx().share().getId(), ids(at.parentChain())), "Saving " + item.getName());
            double size = utf8(content);
            assertSpace(at.ctx().share(), size - item.getSizeBytes());
            return item.setContent(content).setSizeBytes(size).setModifiedAt(Instant.now()).setModifiedByName(client.userName());
        });
    }

    public ShareItem renameItem(String path, String newName, FsClient client) {
        String name = assertValidName(newName);
        return audited(path, client, "RENAME", c -> {
            At at = itemAt(path, client);
            ShareItem item = at.item();
            need("MODIFY", accessFor(client, at.ctx().share().getId(), ids(at.parentChain())), "Renaming " + item.getName());
            if (nameTaken(at.ctx().share().getId(), item.getParentId(), name, item.getId())) {
                throw new FsError("ALREADY_EXISTS", "There is already a file or folder named \"" + name + "\" here.");
            }
            return item.setName(name).setModifiedAt(Instant.now()).setModifiedByName(client.userName());
        });
    }

    public String deleteItem(String path, FsClient client) {
        return audited(path, client, "DELETE", c -> {
            At at = itemAt(path, client);
            ShareItem item = at.item();
            String shareId = at.ctx().share().getId();
            need("MODIFY", accessFor(client, shareId, ids(at.parentChain())), "Deleting " + item.getName());
            if (item.isIsFolder()) {
                for (ShareItem f : descendants(item.getId())) {
                    if (!f.isIsFolder()) continue;
                    List<String> chainIds = new ArrayList<>(ids(at.parentChain()));
                    chainIds.add(item.getId());
                    chainIds.addAll(ancestorsBetween(f.getId(), item.getId()));
                    need("MODIFY", accessFor(client, shareId, chainIds), "Deleting " + f.getName());
                }
            }
            deleteTree(item);
            return item.getName();
        });
    }

    /** ShareItem children cascade in the schema; JPA removes them explicitly, deepest first. */
    private void deleteTree(ShareItem item) {
        if (item.isIsFolder()) {
            for (ShareItem k : db.list("select i from ShareItem i where i.environmentId = :env and i.parentId = :p order by i.id", ShareItem.class, "p", item.getId())) deleteTree(k);
        }
        db.remove(item);
    }

    List<ShareItem> descendants(String folderId) {
        db.flush();
        List<ShareItem> out = new ArrayList<>();
        List<String> frontier = List.of(folderId);
        while (!frontier.isEmpty()) {
            List<ShareItem> kids = db.list("select i from ShareItem i where i.environmentId = :env and i.parentId in :p order by i.id", ShareItem.class, "p", frontier);
            out.addAll(kids);
            frontier = kids.stream().filter(ShareItem::isIsFolder).map(ShareItem::getId).toList();
        }
        return out;
    }

    private List<String> ancestorsBetween(String id, String topId) {
        List<String> out = new ArrayList<>();
        ShareItem cur = db.find(ShareItem.class, id);
        while (cur != null && !cur.getId().equals(topId)) {
            out.add(0, cur.getId());
            cur = cur.getParentId() == null ? null : db.find(ShareItem.class, cur.getParentId());
        }
        return out;
    }

    private ShareItem copyTree(ShareItem src, String shareId, String parentId, String name, String by) {
        Instant now = Instant.now();
        ShareItem created = db.persist(new ShareItem(Db.env(), io.mrta.simulator.common.ids.Ids.newId()).setShareId(shareId).setParentId(parentId).setName(name)
                .setIsFolder(src.isIsFolder()).setContent(src.getContent()).setSizeBytes(src.getSizeBytes()).setCreatedByName(by).setModifiedByName(by)
                .setCreatedAt(now).setModifiedAt(now));
        if (src.isIsFolder()) {
            for (ShareItem k : db.list("select i from ShareItem i where i.environmentId = :env and i.parentId = :p order by i.id", ShareItem.class, "p", src.getId())) {
                copyTree(k, shareId, created.getId(), k.getName(), by);
            }
        }
        return created;
    }

    private double treeSize(ShareItem item) {
        return item.isIsFolder() ? descendants(item.getId()).stream().mapToDouble(ShareItem::getSizeBytes).sum() : item.getSizeBytes();
    }

    public ShareItem copyItem(String srcPath, String destFolderPath, FsClient client, boolean move) {
        return audited(srcPath, client, move ? "MOVE" : "COPY", c -> {
            At src = itemAt(srcPath, client);
            need(move ? "MODIFY" : "READ", accessFor(client, src.ctx().share().getId(), ids(src.parentChain())), (move ? "Moving " : "Copying ") + src.item().getName());
            Connection dest = connect(destFolderPath, client);
            Walk w = walk(dest.share().getId(), dest.unc().parts());
            if (w.missing() != null || (w.target() != null && !w.target().isIsFolder())) throw new FsError("FILE_NOT_FOUND", "The destination folder doesn't exist.");
            need("MODIFY", accessFor(client, dest.share().getId(), ids(w.chain())), "Writing to " + destFolderPath);
            String destParentId = w.target() == null ? null : w.target().getId();
            if (src.item().isIsFolder() && destParentId != null
                    && (destParentId.equals(src.item().getId()) || descendants(src.item().getId()).stream().anyMatch(d -> d.getId().equals(destParentId)))) {
                throw new FsError("BAD_PATH", "The destination folder is a subfolder of the source folder.");
            }
            if (nameTaken(dest.share().getId(), destParentId, src.item().getName(), null)) {
                throw new FsError("ALREADY_EXISTS", "The destination already has a file or folder named \"" + src.item().getName() + "\".");
            }
            double size = treeSize(src.item());
            boolean sameVolume = dest.share().getServer().equals(src.ctx().share().getServer());
            if (!(move && sameVolume)) assertSpace(dest.share(), size);
            if (move && dest.share().getId().equals(src.ctx().share().getId())) {
                return src.item().setParentId(destParentId).setModifiedAt(Instant.now()).setModifiedByName(client.userName());
            }
            ShareItem created = copyTree(src.item(), dest.share().getId(), destParentId, src.item().getName(), client.userName());
            if (move) deleteTree(src.item());
            return created;
        });
    }

    // ── ACLs ──

    public record Ace(String identity, String access, String type, boolean inherited) {
    }

    public record Acl(String path, String owner, boolean inheritanceEnabled, List<Ace> aces) {
    }

    public Acl aclFor(String path, FsClient client) {
        Connection ctx = connect(path, client);
        Walk w = walk(ctx.share().getId(), ctx.unc().parts());
        if (w.missing() != null) throw new FsError("FILE_NOT_FOUND", "Cannot find path because it does not exist.");
        Map<String, String> names = new HashMap<>();
        db.list("select g from SecurityGroup g where g.environmentId = :env", SecurityGroup.class).forEach(g -> names.put(g.getId(), g.getName()));
        boolean inShare = !ctx.unc().parts().isEmpty();
        List<Ace> aces = new ArrayList<>(db.list("select p from NtfsPermission p where p.environmentId = :env and p.shareId = :s order by p.groupId, p.type, p.id",
                NtfsPermission.class, "s", ctx.share().getId()).stream().map(p -> new Ace(names.get(p.getGroupId()), p.getAccess(), p.getType(), inShare)).toList());
        for (ShareItem f : w.chain()) {
            boolean isTarget = w.target() != null && w.target().getId().equals(f.getId());
            List<Ace> own = db.list("select p from FolderPermission p where p.environmentId = :env and p.itemId = :i order by p.groupId, p.type, p.id",
                    FolderPermission.class, "i", f.getId()).stream().map(p -> new Ace(names.get(p.getGroupId()), p.getAccess(), p.getType(), !isTarget)).toList();
            List<Ace> next = new ArrayList<>();
            if (f.isInheritPermissions()) aces.forEach(a -> next.add(new Ace(a.identity(), a.access(), a.type(), true)));
            next.addAll(own);
            aces = next;
        }
        return new Acl(path, "BUILTIN\\Administrators", w.target() != null && w.target().isIsFolder() ? w.target().isInheritPermissions() : true, aces);
    }

    public record ReachableAccess(boolean reachable, String error, String detail, String level) {
    }

    public ReachableAccess shareAccessFrom(String employeeId, String shareId, String deviceId) {
        FileShare share = db.require(FileShare.class, shareId, "File share");
        try {
            connect(share.getUncPath(), new FsClient(employeeId, "", deviceId));
        } catch (FsError e) {
            return new ReachableAccess(false, e.getMessage(), e.detail(), "NONE");
        }
        return new ReachableAccess(true, null, null, access.effectiveAccessAt(employeeId, shareId, List.of(), null).level());
    }

}
