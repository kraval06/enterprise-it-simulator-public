package io.mrta.simulator.devices;

import java.util.ArrayList;
import java.util.Arrays;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import tools.jackson.databind.JsonNode;

/** Port of the functions in src/lib/hardwareProfiles.ts over catalogs.json#/hardware. */
public final class HardwareCatalog {

    private HardwareCatalog() {
    }

    public record Component(String kind, String name, String partNumber, String spec, Map<String, Object> metrics) {
    }

    public record Pnp(String deviceClass, String friendlyName, String provider, String manufacturer, String hardwareId, String instanceId, String version, String date) {
    }

    public record Fit(boolean fits, String reason) {
    }

    /** The profile for an asset model; devices with no asset get the first of their family. */
    public static JsonNode profileFor(JsonNode catalogs, String model, String deviceType) {
        JsonNode profiles = catalogs.path("hardware").path("modelProfiles");
        JsonNode firstLaptop = null;
        JsonNode firstDesktop = null;
        for (JsonNode p : profiles) {
            if (model != null && p.path("model").asString().equals(model)) return p;
            if (firstLaptop == null && "LAPTOP".equals(p.path("family").asString())) firstLaptop = p;
            if (firstDesktop == null && "DESKTOP".equals(p.path("family").asString())) firstDesktop = p;
        }
        return "WINDOWS_DESKTOP".equals(deviceType) ? firstDesktop : firstLaptop;
    }

    /** FNV-1a as legacy computed it with Math.imul (32-bit), then Math.abs on the int32 value. */
    public static long stableHash(String s) {
        // With no characters the JS loop never runs and h stays the double 2166136261 (no int32 cast).
        if (s.isEmpty()) return 2166136261L;
        int h = (int) 2166136261L;
        for (int i = 0; i < s.length(); i++) {
            h = (h ^ s.charAt(i)) * 16777619;
        }
        return Math.abs((long) h);
    }

    private static String w(String s) {
        return s.replaceAll("\\W+", "");
    }

    private static String str(JsonNode p, String f) {
        return p.path(f).asString();
    }

    private static Map<String, Object> m(Object... kv) {
        Map<String, Object> out = new LinkedHashMap<>();
        for (int i = 0; i < kv.length; i += 2) out.put((String) kv[i], kv[i + 1]);
        return out;
    }

    /** parseInt(s, 10) for a leading integer. */
    static int leadingInt(String s) {
        var mt = java.util.regex.Pattern.compile("^\\s*([+-]?\\d+)").matcher(s);
        return mt.find() ? Integer.parseInt(mt.group(1)) : 0;
    }

    public static List<Component> componentsFor(JsonNode profile, String deviceId, int ramGB, int storageGB) {
        long h = stableHash(deviceId);
        String model = str(profile, "model");
        List<Component> out = new ArrayList<>(List.of(
                new Component("SSD", str(profile, "disk"), "SSD-" + w(str(profile, "ssdSpec")), str(profile, "ssdSpec"), m("healthPercent", 92 + h % 8, "reallocatedSectors", 0, "mediaErrors", 0, "capacityGB", storageGB)),
                new Component("RAM", ramGB + " GB " + str(profile, "ramSpec"), "RAM-" + w(str(profile, "ramSpec")), str(profile, "ramSpec"), m("capacityGB", ramGB, "detectedGB", ramGB, "memtestErrors", 0)),
                new Component("FAN", "System fan", str(profile, "fanPart"), "OEM", m("rpm", 2100 + h % 500, "cpuTempC", 44 + h % 12, "gpuTempC", 42 + h % 10, "dustBuildup", false)),
                new Component("KEYBOARD", str(profile, "keyboard"), "KB-" + w(model), "OEM", m("stuckKeys", 0, "deadKeys", 0)),
                new Component("ETHERNET", str(profile, "ethernet"), "NIC-" + str(profile, "family"), "1GbE", m("linkSpeedMbps", 1000, "linkErrors", 0)),
                new Component("AUDIO", str(profile, "audio"), "AUD-" + w(model), "OEM", m("outputDetected", true)),
                new Component("USB_PORT", str(profile, "usbController"), "USB-" + w(model), "OEM", m("portsTotal", 4, "portsWorking", 4))));
        if ("LAPTOP".equals(str(profile, "family"))) {
            JsonNode b = profile.path("battery");
            int designWh = b.path("designWh").asInt();
            JsonNode charger = profile.path("charger");
            out.addAll(List.of(
                    new Component("BATTERY", str(b, "name"), str(b, "part"), str(b, "spec"), m("healthPercent", 86 + h % 14, "cycleCount", 40 + h % 260, "designWh", designWh,
                            "fullChargeWh", Math.round(designWh * 0.9), "charging", true)),
                    new Component("TOUCHPAD", str(profile, "touchpad"), "TP-" + w(model), "OEM", m("responding", true)),
                    new Component("DISPLAY", str(profile, "panel"), "LCD-" + w(model), "OEM", m("deadPixels", 0, "backlightOk", true)),
                    new Component("WIFI", str(profile, "wifi"), "WLAN-M2-CNVIO", "M.2 2230", m("signalDbm", -48 - h % 18, "radioOk", true)),
                    new Component("WEBCAM", str(profile, "webcam"), "CAM-" + w(model), "OEM", m("capturing", true)),
                    new Component("CHARGER", str(charger, "spec") + " AC adapter", str(charger, "part"), str(charger, "spec"), m("outputWatts", leadingInt(str(charger, "spec")), "acConnected", true)),
                    new Component("DOCK", "HP Thunderbolt Dock G4", "DOCK-TB-G4", "Thunderbolt 4", m("connected", true, "displaysDetected", 2, "usbOk", true))));
        } else {
            JsonNode psu = profile.path("psu");
            out.addAll(List.of(
                    new Component("PSU", str(psu, "spec") + " power supply", str(psu, "part"), str(psu, "spec"), m("railVoltageOk", true, "unexpectedShutdowns", 0)),
                    new Component("MONITOR", str(profile, "monitor"), "MON-24-QHD", "24\" DisplayPort", m("signalDetected", true, "deadPixels", 0))));
        }
        return out;
    }

    public static List<Pnp> pnpFor(JsonNode p) {
        String tag = w(str(p, "model")).toUpperCase(Locale.ROOT);
        String maker = str(p, "maker");
        String family = str(p, "family");
        List<Pnp> rows = new ArrayList<>();
        java.util.function.Function<String[], Pnp> row = a -> new Pnp(a[0], a[1], a[2], a.length > 6 ? a[6] : a[2], a[3], a[3] + "\\" + tag + "&0", a[4], a[5]);
        String storage = str(p, "storageController");
        String usb = str(p, "usbController");
        String chipset = str(p, "chipset");
        String monitor = p.hasNonNull("panel") ? str(p, "panel") : p.hasNonNull("monitor") ? str(p, "monitor") : "Generic PnP Monitor";
        rows.add(row.apply(new String[] {"DiskDrive", str(p, "disk"), "Microsoft", "SCSI\\DISK&VEN_NVME&PROD_" + tag, "10.0.22621.1", "2026-01-06", maker}));
        rows.add(row.apply(new String[] {"Storage", storage, storage.startsWith("Intel") ? "Intel Corporation" : "Microsoft", "PCI\\VEN_8086&DEV_A77F&" + tag, "20.1.0.1012", "2026-02-11"}));
        rows.add(row.apply(new String[] {"Keyboard", str(p, "keyboard"), "Microsoft", "LAPTOP".equals(family)
                ? "ACPI\\VEN_" + maker.toUpperCase(Locale.ROOT).substring(0, Math.min(3, maker.length())) + "&DEV_0301" : "HID\\VID_413C&PID_2113&" + tag, "10.0.22621.2", "2026-01-06", maker}));
        rows.add(row.apply(new String[] {"USB", usb, usb.startsWith("AMD") ? "Advanced Micro Devices, Inc." : "Intel Corporation", "PCI\\VEN_8086&DEV_A0ED&" + tag, "10.0.22621.3", "2026-01-22"}));
        rows.add(row.apply(new String[] {"HID", "USB Input Device", "Microsoft", "USB\\VID_046D&PID_C52B&" + tag, "10.0.22621.1", "2026-01-06", "(Standard system devices)"}));
        rows.add(row.apply(new String[] {"System", chipset, chipset.startsWith("AMD") ? "Advanced Micro Devices, Inc." : "INTEL", "PCI\\VEN_8086&DEV_7A04&" + tag, "10.1.19.8", "2026-03-01"}));
        rows.add(row.apply(new String[] {"System", "Trusted Platform Module 2.0", "Microsoft", "ACPI\\MSFT0101&" + tag, "10.0.22621.1", "2026-01-06"}));
        rows.add(row.apply(new String[] {"Monitor", monitor, "Microsoft", "DISPLAY\\" + tag, "10.0.22621.1", "2026-01-06", maker}));
        if ("LAPTOP".equals(family)) {
            String touchpad = str(p, "touchpad");
            rows.add(row.apply(new String[] {"Mouse", touchpad, touchpad.startsWith("Synaptics") ? "Synaptics" : maker, "ACPI\\SYNA3602&" + tag, "19.5.35.6", "2026-02-20", maker}));
            rows.add(row.apply(new String[] {"Battery", "Microsoft ACPI-Compliant Control Method Battery", "Microsoft", "ACPI\\PNP0C0A&" + tag, "10.0.22621.1", "2026-01-06"}));
            rows.add(row.apply(new String[] {"Battery", "Microsoft AC Adapter", "Microsoft", "ACPI\\ACPI0003&" + tag, "10.0.22621.1", "2026-01-06"}));
        } else {
            rows.add(row.apply(new String[] {"Mouse", "HID-compliant mouse", "Microsoft", "HID\\VID_046D&PID_C077&" + tag, "10.0.22621.1", "2026-01-06", "Logitech"}));
        }
        return rows;
    }

    public static Fit partFits(String partKind, String compatibleModels, String partSpec, String componentKind, String componentSpec, String assetModel) {
        if (!partKind.equals(componentKind)) {
            return new Fit(false, "That part is a " + partKind.toLowerCase(Locale.ROOT).replace("_", " ") + ", not a " + componentKind.toLowerCase(Locale.ROOT).replace("_", " ") + ".");
        }
        if (!"*".equals(compatibleModels) && (assetModel == null || Arrays.stream(compatibleModels.split(",", -1)).map(String::strip).noneMatch(assetModel::equals))) {
            return new Fit(false, "That part doesn't fit a " + (assetModel != null ? assetModel : "computer of this model") + ": it's for " + compatibleModels + ".");
        }
        if (!partSpec.equals(componentSpec)) return new Fit(false, "Wrong specification: this computer needs " + componentSpec + "; that part is " + partSpec + ".");
        return new Fit(true, null);
    }

    /** Models with no spare for this component (soldered memory, …). */
    public static List<String> modelsWithoutPart(JsonNode catalogs, String kind) {
        List<String> out = new ArrayList<>();
        for (JsonNode m : catalogs.path("hardware").path("modelProfiles")) {
            Component c = componentsFor(m, "probe", 16, 512).stream().filter(x -> x.kind().equals(kind)).findFirst().orElse(null);
            if (c == null) continue;
            boolean any = false;
            for (JsonNode p : catalogs.path("hardware").path("spareParts")) {
                if (p.path("kind").asString().equals(kind) && partFits(p.path("kind").asString(), p.path("models").asString(), p.path("spec").asString(), c.kind(), c.spec(), m.path("model").asString()).fits()) {
                    any = true;
                    break;
                }
            }
            if (!any) out.add(m.path("model").asString());
        }
        return out;
    }
}
