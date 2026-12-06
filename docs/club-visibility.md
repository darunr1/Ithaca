# Club visibility

Members can read GET /api/organizations/{clubId}/visibility. A current
officer or owner can PUT the complete settings object to that URL.

```json
{ "recruiterDiscovery": false, "courtRankings": false }
```

Both choices default to false, including on older clubs without settings.
Run `npm run db:setup` to refresh the collection validator. No backfill is
required. Settings never grant membership or individual consent. Deploy
the consent checks on discovery and ranking reads before enabling sharing.
