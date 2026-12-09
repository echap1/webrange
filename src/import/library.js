// The challenge library: public repositories of ready-made challenges that
// Settings > Config file > Browse challenges lists, in formats the importer
// reads. Any other GitHub repository or folder URL can be opened there too.
//
//   { title, about, formats, source: "owner/repo[/path]" }   one repository (its challenge folders are listed)
//   { title, about, formats, org, match }                    each matching repository of a GitHub user or organization is one challenge

export const LIBRARY = [
	{ title: "Google CTF", source: "google/google-ctf", formats: "kCTF",
		about: "Every Google CTF since 2016: quals and finals, each challenge a kCTF folder (challenge.yaml, Dockerfile, flag). Older years are mostly handouts." },
	{ title: "kCTF templates", source: "google/kctf/dist/challenge-templates", formats: "kCTF",
		about: "Google's starter challenges for kCTF: a pwn service, a web app and an XSS bot. Small and quick to boot." },
	{ title: "redpwnCTF 2021", source: "redpwn/redpwnctf-2021-challenges", formats: "rCDS",
		about: "All of redpwnCTF 2021 (pwn, web, crypto, rev) with challenge.yaml, containers and flags." },
	{ title: "TJCTF 2024", source: "TJCSec/tjctf-2024-challenges", formats: "rCDS",
		about: "TJCTF 2024's challenges with their sources, servers and flags (challenge.yaml)." },
	{ title: "CyberRangeCZ library", org: "cyberrangecz", match: "^library-", formats: "KYPO",
		about: "KYPO trainings: multi-host networks (topology.yml) with attacker, servers and routers, and levels to play through (training.json)." },
	{ title: "CTF Archives", source: "sajjadium/ctf-archives", formats: "Dockerfile, docker-compose",
		about: "Thousands of challenges from past CTFs, as they were handed out. Many have a Dockerfile or docker-compose.yml; the rest import as files only. Too big to list at once: browse it folder by folder." },
];
