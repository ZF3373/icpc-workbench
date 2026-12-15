# Training the Codeforces solve model

The training command uses public Codeforces contest data and stores a model in the SQLite database passed to it. Close the running workbench before training against its live database file.

```powershell
npm run train:solve -w server -- "D:\path\to\icpc.db" --codeforces 1 2 3 4 5 6 7 8 9 10
```

Provide 10–80 finished official Codeforces contest IDs. Collection uses `problemset.problems`, `contest.standings`, and `contest.ratingChanges`. It includes rated single-person contestants and final results with known problem ratings. Requests are spaced to respect the public API. The process prints skipped contests and its final validation metrics.

The model is only enabled for probability estimates when it has at least 500 samples from 10 contests, the later-contest holdout improves log loss over the difficulty-only baseline, and calibration checks pass. The UI reports the training sample count and holdout contest count. If those gates fail, it stores the measured model as unusable and the UI continues to show difficulty bands without a solve percentage.

For an existing sample JSON file, pass its path in place of `--codeforces`. An optional final JSON path supplies independent later contests for external validation. Sample data can be exported to a new file by setting `ICPC_WORKBENCH_SOLVE_SAMPLE_EXPORT` to a path that does not already exist.
