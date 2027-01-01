#!/usr/bin/env python3
"""Export seven bounded Paperclip issues for the 0418 migration proof.

Reads only the seven named issues and their per-issue activity API. Original
descriptions never leave process memory. stdout is sanitized JSON only.
"""

import argparse
import hashlib
import json
import os
import re
import sys
import urllib.error
import urllib.parse
import urllib.request
import uuid


CASES = (
    "normal",
    "two_sections",
    "empty",
    "code_block",
    "no_verifica",
    "closed",
    "description_changed",
)
HEADING = re.compile(r"^ {0,3}##[ \t]+verifica[ \t]*#*[ \t]*$", re.I)
FENCE = re.compile(r"^ {0,3}(`{3,}|~{3,})")
OTHER_HEADING = re.compile(r"^ {0,3}#{1,2}(?:[ \t]|$)")
LIST_PREFIX = re.compile(r"^(\s*(?:[-*+]|\d+\.)\s+)")


def section_features(description):
    lines = (description or "").replace("\r\n", "\n").replace("\r", "\n").split("\n")
    fence = None
    starts = []
    headings_in_code = 0
    for pos, line in enumerate(lines):
        marker = FENCE.match(line)
        if marker:
            if fence is None:
                fence = marker.group(1)[0]
            elif fence == marker.group(1)[0]:
                fence = None
            continue
        if HEADING.match(line):
            if fence is not None:
                headings_in_code += 1
            else:
                starts.append(pos)
    if not starts:
        return {"sections": 0, "empty": False, "headings_in_code": headings_in_code}
    end = next((pos for pos in range(starts[0] + 1, len(lines)) if
                HEADING.match(lines[pos]) or OTHER_HEADING.match(lines[pos])), len(lines))
    body = "\n".join(line.rstrip(" \t") for line in lines[starts[0] + 1:end]).strip()
    return {"sections": len(starts), "empty": not body, "headings_in_code": headings_in_code}


def mask(description):
    """Keep line lengths, whitespace, heading/fence/list syntax and Verifica markers."""
    if description is None:
        return None
    output = []
    for line in description.replace("\r\n", "\n").replace("\r", "\n").split("\n"):
        if HEADING.match(line):
            output.append(line)
            continue
        prefix = FENCE.match(line) or re.match(r"^( {0,3}#{1,2}[ \t]+)", line) or LIST_PREFIX.match(line)
        keep = prefix.end() if prefix else 0
        output.append(line[:keep] + "".join(char if char.isspace() else "x" for char in line[keep:]))
    return "\n".join(output)


class AliasMap:
    def __init__(self):
        self.agents = {}
        self.users = {}

    def agent(self, value):
        if value is None:
            return None
        if value not in self.agents:
            self.agents[value] = str(uuid.uuid4())
        return self.agents[value]

    def user(self, value):
        if value is None:
            return None
        if value not in self.users:
            self.users[value] = "utente-" + str(len(self.users) + 1)
        return self.users[value]

    def actor(self, actor_type, actor_id, agent_id):
        if actor_type == "agent":
            return self.agent(agent_id or actor_id)
        if actor_type == "user":
            return self.user(actor_id)
        return "sistema"


def api_get(base, key, path):
    request = urllib.request.Request(base + "/api/" + path,
                                     headers={"Authorization": "Bearer " + key})
    try:
        with urllib.request.urlopen(request, timeout=30) as response:
            return json.load(response)
    except urllib.error.HTTPError as error:
        raise RuntimeError(f"API GET {path.split('?')[0]} returned HTTP {error.code}") from None


def check_case(case, issue, activity):
    features = section_features(issue.get("description"))
    open_issue = issue["status"] not in ("done", "cancelled")
    changes = [row for row in activity if row.get("action") == "issue.updated"
               and row.get("entityType") == "issue" and row.get("entityId") == issue["id"]
               and "description" in (row.get("details") or {}).get("_previous", {})
               and row.get("createdAt", "") > issue["createdAt"]]
    matches = {
        "normal": open_issue and features["sections"] == 1 and not features["empty"] and not changes,
        "two_sections": open_issue and features["sections"] >= 2,
        "empty": open_issue and features["sections"] == 1 and features["empty"],
        "code_block": open_issue and features["sections"] == 0 and features["headings_in_code"] > 0,
        "no_verifica": open_issue and features["sections"] == 0 and features["headings_in_code"] == 0,
        "closed": not open_issue and features["sections"] > 0,
        "description_changed": open_issue and features["sections"] > 0 and bool(changes),
    }
    if not matches[case]:
        raise ValueError(f"{case}: issue {issue['id']} does not match required structure")
    return features, changes


def export(base, key, company_id, choices):
    aliases = AliasMap()
    issues = []
    history = []
    features_by_case = {}
    for case in CASES:
        issue_id = choices[case]
        issue = api_get(base, key, "issues/" + issue_id)
        if issue["id"] != issue_id or issue["companyId"] != company_id:
            raise ValueError(f"{case}: issue scope mismatch")
        activity = api_get(base, key, "issues/" + issue_id + "/activity?view=full")
        confirmed = api_get(base, key, "issues/" + issue_id)
        stable_fields = ("id", "companyId", "status", "description", "createdAt",
                         "updatedAt", "createdByAgentId", "createdByUserId")
        if any(issue.get(field) != confirmed.get(field) for field in stable_fields):
            raise RuntimeError(f"{case}: issue changed during export; retry the sample")
        features, changes = check_case(case, issue, activity)
        features_by_case[case] = features
        issues.append({
            "id": issue_id, "companyId": company_id, "status": issue["status"],
            "description": mask(issue.get("description")), "createdAt": issue["createdAt"],
            "createdByAgentId": aliases.agent(issue.get("createdByAgentId")),
            "createdByUserId": aliases.user(issue.get("createdByUserId")),
        })
        for row in changes:
            history.append({
                "id": row["id"], "companyId": company_id, "entityType": "issue",
                "entityId": issue_id, "action": "issue.updated", "createdAt": row["createdAt"],
                "actorType": row["actorType"], "actorId": aliases.actor(
                    row["actorType"], row.get("actorId"), row.get("agentId")),
                "agentId": aliases.agent(row.get("agentId")),
                "details": {"_previous": {"description": mask(
                    row["details"]["_previous"].get("description"))}},
            })
    return {"format": "age-7533-sample-v1", "companyId": company_id,
            "issues": issues, "activityLog": history,
            "agents": list(aliases.agents.values()), "caseFeatures": features_by_case}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--company-id", required=True, type=uuid.UUID)
    parser.add_argument("--case", action="append", required=True, metavar="NAME=UUID")
    args = parser.parse_args()
    choices = {}
    for pair in args.case:
        name, sep, issue_id = pair.partition("=")
        if not sep or name not in CASES or name in choices:
            parser.error("--case must name each required case exactly once")
        choices[name] = str(uuid.UUID(issue_id))
    if set(choices) != set(CASES) or len(set(choices.values())) != 7:
        parser.error("exactly seven distinct UUIDs are required")
    base = os.environ.get("PAPERCLIP_API_URL", "").rstrip("/")
    if base.endswith("/api"):
        base = base[:-4]
    key = os.environ.get("PAPERCLIP_API_KEY", "")
    if not base or not key:
        parser.error("PAPERCLIP_API_URL and PAPERCLIP_API_KEY are required")
    result = export(base, key, str(args.company_id), choices)
    payload = (json.dumps(result, sort_keys=True, ensure_ascii=False,
                          separators=(",", ":")) + "\n").encode("utf-8")
    sys.stdout.buffer.write(payload)
    print("sample_sha256=" + hashlib.sha256(payload).hexdigest(), file=sys.stderr)


if __name__ == "__main__":
    main()
