import argparse
import base64
import csv
import gzip
import io
import json
import os
import re
import ssl
import sys
from collections import defaultdict
from datetime import datetime, timezone
from pathlib import Path
from urllib.parse import urlsplit
from urllib.request import HTTPRedirectHandler, HTTPSHandler, Request, build_opener

CVE_PATTERN = r"CVE-\d{4}-\d{4,}"
MONTHS = "Jan Feb Mar Apr May Jun Jul Aug Sep Oct Nov Dec".split()


class NoRedirect(HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        return None


def https_base(value):
    parsed = urlsplit(value)
    if parsed.scheme != "https" or not parsed.hostname or parsed.username or parsed.query or parsed.fragment:
        raise ValueError("Une URL HTTPS sans identifiants est requise.")
    return value.rstrip("/")


def request(url, body=None, headers=None, method=None, ca=None):
    headers = {"Accept": "application/json", **(headers or {})}
    if body is not None:
        headers["Content-Type"] = "application/json"
        body = json.dumps(body, separators=(",", ":"), ensure_ascii=False).encode()
    opener = build_opener(NoRedirect(), HTTPSHandler(context=ssl.create_default_context(cafile=ca)))
    with opener.open(Request(url, body, headers, method=method), timeout=45) as response:
        return response.read()


def index_findings():
    base = https_base(os.environ["WAZUH_INDEXER_URL"])
    credentials = f'{os.environ["WAZUH_INDEXER_USER"]}:{os.environ["WAZUH_INDEXER_PASSWORD"]}'
    auth = {"Authorization": "Basic " + base64.b64encode(credentials.encode()).decode()}
    index = os.getenv("WAZUH_INDEX", "wazuh-states-vulnerabilities-*")
    if not re.fullmatch(r"wazuh-states-vulnerabilities-[a-zA-Z0-9_.*-]*", index):
        raise ValueError("Index Wazuh invalide.")

    def query(path, body, method=None):
        return json.loads(request(base + path, body, auth, method, os.getenv("WAZUH_CA_FILE")))

    scroll_id = None
    try:
        page = query(f"/{index}/_search?scroll=2m&allow_partial_search_results=false", {
            "size": 1000, "sort": ["_doc"], "track_total_hits": True,
            "_source": ["agent.id", "agent.name", "host.os", "package.name", "package.version",
                        "package.source", "package.type", "vulnerability", "wazuh.cluster.name"]
        })
        expected = page["hits"]["total"]["value"]
        count = 0
        while True:
            scroll_id = page.get("_scroll_id", scroll_id)
            if page.get("timed_out") or page["_shards"]["failed"] or not page["_shards"]["successful"]:
                raise ValueError("Relevé partiel renvoyé par l'indexeur.")
            hits = page["hits"]["hits"]
            if not hits:
                break
            for hit in hits:
                count += 1
                yield hit["_source"]
            if count == expected:
                break
            page = query("/_search/scroll", {"scroll": "2m", "scroll_id": scroll_id})
        if count != expected:
            raise ValueError("Nombre de constats incohérent dans le relevé.")
    finally:
        if scroll_id:
            try:
                query("/_search/scroll", {"scroll_id": [scroll_id]}, "DELETE")
            except OSError:
                print("Contexte de lecture laissé à l'expiration.", file=sys.stderr)


def optional_feed(name, fetch, fallback):
    try:
        return fetch()
    except (OSError, ValueError, KeyError) as error:
        print(f"{name} indisponible ({type(error).__name__}).", file=sys.stderr)
        return fallback


def load_kev():
    url = "https://www.cisa.gov/sites/default/files/feeds/known_exploited_vulnerabilities.json"
    return {entry["cveID"] for entry in json.loads(request(url))["vulnerabilities"]}


def load_epss(cves):
    url = "https://epss.cyentia.com/epss_scores-current.csv.gz"
    with io.TextIOWrapper(gzip.GzipFile(fileobj=io.BytesIO(request(url))), encoding="utf-8") as scores:
        next(scores)
        return {row["cve"]: float(row["epss"]) for row in csv.DictReader(scores) if row["cve"] in cves}


def load_msrc(month, cves):
    document = json.loads(request(f"https://api.msrc.microsoft.com/cvrf/v3.0/cvrf/{month}"))
    patches = defaultdict(set)
    for vulnerability in document["Vulnerability"]:
        cve = vulnerability["CVE"]
        if cve not in cves:
            continue
        for fix in vulnerability.get("Remediations") or []:
            kb = re.fullmatch(r"(?:KB)?(\d{6,8})", fix.get("Description", {}).get("Value", "").strip())
            build = fix.get("FixedBuild") or ""
            if fix.get("Type") != 2 or not kb or not re.fullmatch(r"\d+(?:\.\d+){3}", build):
                continue
            for product in fix.get("ProductID") or []:
                patches[cve, product].add((build, "KB" + kb[1]))
    return patches


def windows_patch(item, context, os_info, msrc):
    product = context.get("msrcProductId")
    installed = os_info.get("version") or ""
    if not product or not re.fullmatch(r"\d+(?:\.\d+){3}", installed):
        return
    installed_parts = tuple(map(int, installed.split(".")))
    fixes = []
    for build, kb in msrc.get((item["cve"], product), ()):
        parts = tuple(map(int, build.split(".")))
        if installed_parts[:3] == parts[:3] and installed_parts < parts:
            fixes.append((parts, kb))
    if fixes:
        minimum_build = min(parts for parts, _ in fixes)
        candidates = {kb for parts, kb in fixes if parts == minimum_build}
        if len(candidates) == 1:
            kb = candidates.pop()
            item["patch"] = {"id": kb, "target": product, "url": "https://support.microsoft.com/help/" + kb[2:]}
            item["advisory"] = "https://msrc.microsoft.com/update-guide/vulnerability/" + item["cve"]


def debian_patch(item, package, os_info, debian, aliases):
    item["advisory"] = "https://security-tracker.debian.org/tracker/" + item["cve"]
    major = (os_info.get("version") or "").split(".")[0]
    release = {"11": "bullseye", "12": "bookworm", "13": "trixie"}.get(major)
    source = package.get("source") or aliases.get(item["software"], item["software"])
    entry = debian.get(source, {}).get(item["cve"], {}).get("releases", {}).get(release, {})
    fixed = entry.get("fixed_version")
    if entry.get("status") == "resolved" and fixed and fixed != "0":
        item["patch"] = {"id": f'{item["software"]} ≥ {fixed}', "target": f'Debian {release}',
                         "url": item["advisory"]}


def build_snapshot(raw, config, captured_at, enrich):
    rows = []
    publication_months = set()
    for data in raw:
        agent = data["agent"]
        package = data["package"]
        vulnerability = data["vulnerability"]
        cve = vulnerability["id"]
        if not re.fullmatch(CVE_PATTERN, cve):
            continue
        os_info = data.get("host", {}).get("os", {})
        cluster = data.get("wazuh", {}).get("cluster", {}).get("name")
        identity = f'{cluster}/{agent["id"]}' if cluster else agent["id"]
        context = config.get("agents", {}).get(identity, {})
        published = re.match(r"(\d{4})-(0[1-9]|1[0-2])-", vulnerability.get("published_at") or "")
        if context.get("msrcProductId") and published:
            publication_months.add((int(published[1]), int(published[2])))
        row = {"cve": cve, "agentId": identity, "host": agent["name"], "software": package["name"]}
        for key in ("site", "vlan", "exposure", "criticalAsset"):
            if key in context:
                row[key] = context[key]
        for key, value in (("os", os_info.get("full") or os_info.get("name")), ("version", package.get("version"))):
            if value:
                row[key] = value
        score = vulnerability.get("score") or {}
        if isinstance(score.get("base"), (int, float)):
            row["cvss"] = score["base"]
        if isinstance(score.get("vector"), str):
            row["networkVector"] = bool(re.search(r"(?:^|/)AV:N(?:/|$)", score["vector"]))
        references = (vulnerability.get("reference") or "").split(",")
        row["advisory"] = next((reference.strip() for reference in references
                                if reference.strip().startswith("https://")),
                               "https://nvd.nist.gov/vuln/detail/" + cve)
        rows.append((row, package, os_info, context))

    cves = {row["cve"] for row, *_ in rows}
    kev = optional_feed("CISA KEV", load_kev, None) if enrich and cves else None
    epss = optional_feed("EPSS", lambda: load_epss(cves), {}) if enrich and cves else {}
    has_debian = any(system.get("platform") == "debian" for _, _, system, _ in rows)
    debian = optional_feed("Debian Security Tracker", lambda: json.loads(
        request("https://security-tracker.debian.org/tracker/data/json")), {}) if enrich and has_debian else {}
    msrc = defaultdict(set)
    if enrich and any(context.get("msrcProductId") for _, _, _, context in rows):
        recent = [f"{year}-{MONTHS[month - 1]}" for year, month in sorted(publication_months, reverse=True)[:12]]
        for month in dict.fromkeys(recent + config.get("msrcMonths", [])):
            if not re.fullmatch(r"\d{4}-[A-Za-z]{3}", month):
                raise ValueError("Mois MSRC invalide.")
            for key, fixes in optional_feed("Microsoft MSRC", lambda: load_msrc(month, cves), {}).items():
                msrc[key].update(fixes)
    for row, package, system, context in rows:
        if kev is not None:
            row["kev"] = row["cve"] in kev
        if row["cve"] in epss:
            row["epss"] = epss[row["cve"]]
        if system.get("type") == "windows" or system.get("platform") == "windows":
            windows_patch(row, context, system, msrc)
        if system.get("platform") == "debian" and package.get("type") == "deb":
            debian_patch(row, package, system, debian, config.get("debianSourcePackages", {}))
    return {"version": 1, "capturedAt": captured_at, "findings": [row for row, *_ in rows]}


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--output", type=Path, help="Enregistrer un relevé pour import manuel.")
    parser.add_argument("--offline", action="store_true", help="Désactiver les flux publics.")
    args = parser.parse_args()
    config_path = os.getenv("WAZUH_COLLECTOR_CONFIG")
    config = json.loads(Path(config_path).read_text(encoding="utf-8")) if config_path else {}
    captured_at = datetime.now(timezone.utc).isoformat(timespec="milliseconds").replace("+00:00", "Z")
    snapshot = build_snapshot(list(index_findings()), config, captured_at, not args.offline)
    if args.output:
        with args.output.open("x", encoding="utf-8") as report:
            json.dump(snapshot, report, ensure_ascii=False, separators=(",", ":"))
    else:
        base = https_base(os.environ["MAINTENANCEBOARD_URL"])
        token = os.environ["WAZUH_COLLECTOR_TOKEN"]
        request(base + "/api/vulnerabilities/collect", snapshot, {"Authorization": "Bearer " + token},
                ca=os.getenv("MAINTENANCEBOARD_CA_FILE"))
    print(f'{len(snapshot["findings"])} constats Wazuh traités.')


if __name__ == "__main__":
    main()
