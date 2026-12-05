"""Privacy and structural checks for the bounded migration sample tool."""

import runpy
import unittest
from pathlib import Path
from uuid import UUID


tool = runpy.run_path(str(Path(__file__).with_name("age-7533-sample.py")))
mask = tool["mask"]
features = tool["section_features"]
AliasMap = tool["AliasMap"]
export = tool["export"]


class SampleTests(unittest.TestCase):
    def test_scrubs_personal_text_even_in_fence_metadata(self):
        source = (
            "# Mario Rossi <mario@example.org>\n"
            "```secret private-token\n"
            "## Verifica\n"
            "```\n"
            "## Verifica\n"
            "- Scrivere a mario@example.org\n"
        )
        sanitized = mask(source)
        self.assertNotIn("Mario", sanitized)
        self.assertNotIn("mario@example.org", sanitized)
        self.assertNotIn("private-token", sanitized)
        self.assertEqual(features(source), features(sanitized))
        self.assertEqual([len(x) for x in source.splitlines()],
                         [len(x) for x in sanitized.splitlines()])

    def test_preserves_empty_and_duplicate_sections(self):
        for source in ("## Verifica\n", "## Verifica\n\n## Verifica\n- a"):
            self.assertEqual(features(source), features(mask(source)))

    def test_actor_aliases_preserve_equality_without_source_ids(self):
        aliases = AliasMap()
        original = "5ca1c9a3-4f82-4017-b9b5-48a99aef66aa"
        synthetic = aliases.agent(original)
        self.assertEqual(synthetic, aliases.actor("agent", original, original))
        self.assertNotEqual(synthetic, original)

    def test_exact_seven_api_reads_emit_only_masked_history(self):
        company = str(UUID(int=999))
        descriptions = {
            "normal": "## Verifica\n- Mario Rossi",
            "two_sections": "## Verifica\n- Mario\n## Verifica\n- Rossi",
            "empty": "## Verifica\n",
            "code_block": "```private\n## Verifica\n```",
            "no_verifica": "Mario Rossi",
            "closed": "## Verifica\n- Mario Rossi",
            "description_changed": "## Verifica\n- Mario Rossi",
        }
        choices = {name: str(UUID(int=number + 1)) for number, name in
                   enumerate(tool["CASES"])}
        originals = {}
        for name, issue_id in choices.items():
            originals[issue_id] = {
                "id": issue_id, "companyId": company,
                "status": "done" if name == "closed" else "todo",
                "description": descriptions[name],
                "createdAt": "2026-01-01T00:00:00.000Z",
                "updatedAt": "2026-01-01T00:00:00.000Z",
                "createdByAgentId": str(UUID(int=55)), "createdByUserId": None,
            }
        calls = []

        def fake_get(_base, _key, path):
            calls.append(path)
            issue_id = path.split("/")[1]
            if "/activity" not in path:
                return originals[issue_id]
            if issue_id != choices["description_changed"]:
                return []
            return [{
                "id": str(UUID(int=100)), "entityType": "issue", "entityId": issue_id,
                "action": "issue.updated", "createdAt": "2026-01-02T00:00:00.000Z",
                "actorType": "agent", "actorId": str(UUID(int=55)),
                "agentId": str(UUID(int=55)),
                "details": {"_previous": {"description": "Mario Rossi"}},
            }]

        globals_ = export.__globals__
        original_get = globals_["api_get"]
        globals_["api_get"] = fake_get
        try:
            result = export("http://unused", "unused", company, choices)
        finally:
            globals_["api_get"] = original_get
        self.assertEqual(len(result["issues"]), 7)
        self.assertEqual(len(result["activityLog"]), 1)
        self.assertEqual(len(calls), 21)
        self.assertNotIn("Mario", str(result))
        self.assertNotIn("Rossi", str(result))
        self.assertEqual(result["issues"][-1]["createdByAgentId"],
                         result["activityLog"][0]["agentId"])


if __name__ == "__main__":
    unittest.main()
