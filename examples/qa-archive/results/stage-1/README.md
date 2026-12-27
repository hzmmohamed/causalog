# Stage 1: benchmarks

Written by `node bench/run.ts`; times are milliseconds. Cold is the first run on a new store layer, warm the p50 and p99 of the runs after it, cached the runs after one priming run with `Queries.FoldCache.layerMemory()` provided. A tag's feed in stage 1 reads every question and tests the tag in process: the SQL stores can't test a substring, and stage 2 makes tags a list.

<!-- store:memory -->
## memory (filled fresh)

Site coffee, up to 2017-12-31T23:59:59.999Z; commit `7bd5d294ab`; Linux 6.18.66, 20× 12th Gen Intel(R) Core(TM) i7-12700H, Node v24.22.3.

Import: 4710 UserRegistered, 835 QuestionAsked, 1699 AnswerPosted in 1.67 s (4346 events/s through the commands).

Headline, warm p50 (median over the cases): lineage 0.778 ms · tag 3.45 ms · tag + payload 3.13 ms · fold 0.76 ms.

| Case | Kind | Cold | Warm p50 | Warm p99 | Cached p50 | Cache | Events |
|---|---|---|---|---|---|---|---|
| question 70 (10 answers) | lineage | 4.96 ms | 0.919 ms | 2.25 ms | 0.151 ms | advanced | 11 |
| question 81 (10 answers) | lineage | 1.25 ms | 0.824 ms | 1.1 ms | 0.0834 ms | advanced | 11 |
| question 1982 (9 answers) | lineage | 1.04 ms | 0.915 ms | 2.01 ms | 0.0797 ms | advanced | 10 |
| question 2186 (9 answers) | lineage | 1.37 ms | 1 ms | 1.4 ms | 0.0759 ms | advanced | 10 |
| question 3198 (9 answers) | lineage | 1.47 ms | 0.8 ms | 1.16 ms | 0.0841 ms | advanced | 10 |
| question 366 (1 answers) | lineage | 0.941 ms | 0.76 ms | 1.51 ms | 0.0874 ms | advanced | 2 |
| question 1749 (8 answers) | lineage | 0.882 ms | 0.775 ms | 1.43 ms | 0.0695 ms | advanced | 9 |
| question 3715 (2 answers) | lineage | 0.902 ms | 0.73 ms | 0.856 ms | 0.0642 ms | advanced | 3 |
| question 3212 (0 answers) | lineage | 0.795 ms | 0.778 ms | 1.79 ms | 0.0787 ms | advanced | 1 |
| question 2429 (0 answers) | lineage | 1.03 ms | 0.758 ms | 1.03 ms | 0.0713 ms | advanced | 1 |
| the newest 30 questions | tag | 5.21 ms | 3.45 ms | 4.71 ms | 0.0637 ms | advanced | 30 |
| tag brewing-process (99 questions) | tag + payload | 3.51 ms | 3.48 ms | 4.35 ms | 0.11 ms | advanced | 99 |
| tag espresso (94 questions) | tag + payload | 4.19 ms | 3.05 ms | 3.52 ms | 0.0887 ms | advanced | 94 |
| tag flavor (77 questions) | tag + payload | 3.08 ms | 3.27 ms | 3.81 ms | 0.0918 ms | advanced | 77 |
| tag beans (61 questions) | tag + payload | 3.36 ms | 3 ms | 3.5 ms | 0.0905 ms | advanced | 61 |
| tag ground-coffee (59 questions) | tag + payload | 3.06 ms | 3.13 ms | 4.15 ms | 0.0972 ms | advanced | 59 |
| tag steamed-milk (11 questions) | tag + payload | 3.17 ms | 3.18 ms | 3.87 ms | 0.0966 ms | advanced | 11 |
| tag induction (3 questions) | tag + payload | 3.7 ms | 3.05 ms | 3.69 ms | 0.0889 ms | advanced | 3 |
| tag technique (2 questions) | tag + payload | 2.85 ms | 3.32 ms | 4.09 ms | 0.104 ms | advanced | 2 |
| tag quality (7 questions) | tag + payload | 3.19 ms | 3.12 ms | 3.65 ms | 0.102 ms | advanced | 7 |
| tag freshness (1 questions) | tag + payload | 3.18 ms | 3.32 ms | 4.06 ms | 0.0902 ms | advanced | 1 |
| user 1848 (136 posts) | fold | 2.95 ms | 1.22 ms | 1.91 ms | 0.0501 ms | advanced | 136 |
| user 262 (101 posts) | fold | 1.17 ms | 1.04 ms | 1.72 ms | 0.0509 ms | advanced | 101 |
| user 76 (95 posts) | fold | 1.1 ms | 1.05 ms | 1.59 ms | 0.061 ms | advanced | 95 |
| user 127 (73 posts) | fold | 1.61 ms | 1.23 ms | 1.58 ms | 0.0653 ms | advanced | 73 |
| user 4114 (42 posts) | fold | 0.973 ms | 0.858 ms | 1.32 ms | 0.0506 ms | advanced | 42 |
| user 2363 (1 posts) | fold | 0.787 ms | 0.721 ms | 0.801 ms | 0.0522 ms | advanced | 1 |
| user 2899 (1 posts) | fold | 0.769 ms | 0.706 ms | 1.27 ms | 0.0465 ms | advanced | 1 |
| user 2367 (4 posts) | fold | 0.748 ms | 0.746 ms | 1.29 ms | 0.0466 ms | advanced | 4 |
| user 1343 (1 posts) | fold | 0.852 ms | 0.741 ms | 0.787 ms | 0.0477 ms | advanced | 1 |
| user 3678 (2 posts) | fold | 0.811 ms | 0.76 ms | 1.25 ms | 0.0515 ms | advanced | 2 |
<!-- /store:memory -->

<!-- store:sqlite -->
## sqlite (filled fresh)

Site coffee, up to 2017-12-31T23:59:59.999Z; commit `7bd5d294ab`; Linux 6.18.66, 20× 12th Gen Intel(R) Core(TM) i7-12700H, Node v24.22.3.

Import: 4710 UserRegistered, 835 QuestionAsked, 1699 AnswerPosted in 25.4 s (285 events/s through the commands).

Headline, warm p50 (median over the cases): lineage 2.14 ms · tag 14.4 ms · tag + payload 12.1 ms · fold 4.65 ms.

| Case | Kind | Cold | Warm p50 | Warm p99 | Cached p50 | Cache | Events |
|---|---|---|---|---|---|---|---|
| question 70 (10 answers) | lineage | 5.67 ms | 2.42 ms | 3.11 ms | 0.252 ms | advanced | 11 |
| question 81 (10 answers) | lineage | 2.96 ms | 2.27 ms | 4.69 ms | 0.16 ms | advanced | 11 |
| question 1982 (9 answers) | lineage | 2.53 ms | 2.23 ms | 2.45 ms | 0.206 ms | advanced | 10 |
| question 2186 (9 answers) | lineage | 2.78 ms | 2.42 ms | 3.09 ms | 0.154 ms | advanced | 10 |
| question 3198 (9 answers) | lineage | 2.7 ms | 2.04 ms | 2.45 ms | 0.199 ms | advanced | 10 |
| question 366 (1 answers) | lineage | 2.39 ms | 2.16 ms | 2.56 ms | 0.205 ms | advanced | 2 |
| question 1749 (8 answers) | lineage | 2.6 ms | 1.93 ms | 2.55 ms | 0.168 ms | advanced | 9 |
| question 3715 (2 answers) | lineage | 2.21 ms | 1.94 ms | 2.52 ms | 0.148 ms | advanced | 3 |
| question 3212 (0 answers) | lineage | 2.46 ms | 2.14 ms | 2.5 ms | 0.127 ms | advanced | 1 |
| question 2429 (0 answers) | lineage | 2.32 ms | 1.84 ms | 2.37 ms | 0.145 ms | advanced | 1 |
| the newest 30 questions | tag | 14.2 ms | 14.4 ms | 17.8 ms | 0.118 ms | advanced | 30 |
| tag brewing-process (99 questions) | tag + payload | 12.9 ms | 12.7 ms | 18.4 ms | 0.138 ms | advanced | 99 |
| tag espresso (94 questions) | tag + payload | 14.6 ms | 12.7 ms | 26.6 ms | 0.157 ms | advanced | 94 |
| tag flavor (77 questions) | tag + payload | 14.1 ms | 12.1 ms | 14.8 ms | 0.137 ms | advanced | 77 |
| tag beans (61 questions) | tag + payload | 14.6 ms | 13 ms | 16 ms | 0.192 ms | advanced | 61 |
| tag ground-coffee (59 questions) | tag + payload | 12.7 ms | 12 ms | 27.5 ms | 0.126 ms | advanced | 59 |
| tag steamed-milk (11 questions) | tag + payload | 14.2 ms | 12.2 ms | 15.6 ms | 0.16 ms | advanced | 11 |
| tag induction (3 questions) | tag + payload | 11.9 ms | 12.1 ms | 14.4 ms | 0.139 ms | advanced | 3 |
| tag technique (2 questions) | tag + payload | 11.9 ms | 12.1 ms | 18.7 ms | 0.147 ms | advanced | 2 |
| tag quality (7 questions) | tag + payload | 13.9 ms | 12.1 ms | 15.1 ms | 0.125 ms | advanced | 7 |
| tag freshness (1 questions) | tag + payload | 14.3 ms | 12.2 ms | 14.6 ms | 0.124 ms | advanced | 1 |
| user 1848 (136 posts) | fold | 6.96 ms | 4.87 ms | 5.74 ms | 0.0959 ms | advanced | 136 |
| user 262 (101 posts) | fold | 5.36 ms | 4.91 ms | 5.83 ms | 0.108 ms | advanced | 101 |
| user 76 (95 posts) | fold | 5.1 ms | 4.83 ms | 5.73 ms | 0.101 ms | advanced | 95 |
| user 127 (73 posts) | fold | 5.27 ms | 4.65 ms | 5.33 ms | 0.11 ms | advanced | 73 |
| user 4114 (42 posts) | fold | 5.49 ms | 4.46 ms | 5.05 ms | 0.0974 ms | advanced | 42 |
| user 2363 (1 posts) | fold | 5.1 ms | 4.71 ms | 5.98 ms | 0.104 ms | advanced | 1 |
| user 2899 (1 posts) | fold | 5.99 ms | 4.82 ms | 6.33 ms | 0.0881 ms | advanced | 1 |
| user 2367 (4 posts) | fold | 4.93 ms | 4.21 ms | 4.56 ms | 0.0998 ms | advanced | 4 |
| user 1343 (1 posts) | fold | 4.94 ms | 4.18 ms | 4.38 ms | 0.0863 ms | advanced | 1 |
| user 3678 (2 posts) | fold | 5.54 ms | 4.34 ms | 5.91 ms | 0.0823 ms | advanced | 2 |
<!-- /store:sqlite -->

<!-- store:postgres -->
## postgres

Site coffee, up to 2017-12-31T23:59:59.999Z; commit `7bd5d294ab`; Linux 6.18.66, 20× 12th Gen Intel(R) Core(TM) i7-12700H, Node v24.22.3, PostgreSQL 16.15.

Import: 4710 UserRegistered, 835 QuestionAsked, 1699 AnswerPosted in 7.12 s (1017 events/s through the commands).

Headline, warm p50 (median over the cases): lineage 1.68 ms · tag 12.1 ms · tag + payload 11 ms · fold 1.2 ms.

| Case | Kind | Cold | Warm p50 | Warm p99 | Cached p50 | Cache | Events |
|---|---|---|---|---|---|---|---|
| question 70 (10 answers) | lineage | 9.07 ms | 2.34 ms | 4.64 ms | 0.553 ms | advanced | 11 |
| question 81 (10 answers) | lineage | 4.99 ms | 1.7 ms | 2.4 ms | 0.393 ms | advanced | 11 |
| question 1982 (9 answers) | lineage | 5.01 ms | 1.68 ms | 3.62 ms | 0.505 ms | advanced | 10 |
| question 2186 (9 answers) | lineage | 4.3 ms | 1.82 ms | 2.02 ms | 0.238 ms | advanced | 10 |
| question 3198 (9 answers) | lineage | 4.78 ms | 2.02 ms | 2.36 ms | 0.333 ms | advanced | 10 |
| question 366 (1 answers) | lineage | 4.71 ms | 1.65 ms | 2 ms | 0.257 ms | advanced | 2 |
| question 1749 (8 answers) | lineage | 2.99 ms | 1.81 ms | 2.07 ms | 0.361 ms | advanced | 9 |
| question 3715 (2 answers) | lineage | 4.45 ms | 1.37 ms | 1.99 ms | 0.44 ms | advanced | 3 |
| question 3212 (0 answers) | lineage | 4.45 ms | 0.712 ms | 1.48 ms | 0.431 ms | advanced | 1 |
| question 2429 (0 answers) | lineage | 3.14 ms | 0.76 ms | 1.63 ms | 0.506 ms | advanced | 1 |
| the newest 30 questions | tag | 17.1 ms | 12.1 ms | 17.6 ms | 0.193 ms | advanced | 30 |
| tag brewing-process (99 questions) | tag + payload | 12.7 ms | 11.7 ms | 14.5 ms | 0.266 ms | advanced | 99 |
| tag espresso (94 questions) | tag + payload | 12.1 ms | 11.2 ms | 13.6 ms | 0.475 ms | advanced | 94 |
| tag flavor (77 questions) | tag + payload | 14.3 ms | 11.1 ms | 16.6 ms | 0.384 ms | advanced | 77 |
| tag beans (61 questions) | tag + payload | 12.9 ms | 11.1 ms | 13.2 ms | 0.452 ms | advanced | 61 |
| tag ground-coffee (59 questions) | tag + payload | 12.6 ms | 11.1 ms | 13.1 ms | 0.413 ms | advanced | 59 |
| tag steamed-milk (11 questions) | tag + payload | 12.1 ms | 11 ms | 13 ms | 0.42 ms | advanced | 11 |
| tag induction (3 questions) | tag + payload | 16.5 ms | 10.9 ms | 13.3 ms | 0.377 ms | advanced | 3 |
| tag technique (2 questions) | tag + payload | 14.7 ms | 10.6 ms | 16.9 ms | 0.342 ms | advanced | 2 |
| tag quality (7 questions) | tag + payload | 12 ms | 10.8 ms | 13.1 ms | 0.334 ms | advanced | 7 |
| tag freshness (1 questions) | tag + payload | 12.2 ms | 10.9 ms | 12.6 ms | 0.389 ms | advanced | 1 |
| user 1848 (136 posts) | fold | 7.89 ms | 1.67 ms | 2.95 ms | 0.158 ms | advanced | 136 |
| user 262 (101 posts) | fold | 3.84 ms | 1.61 ms | 2.64 ms | 0.377 ms | advanced | 101 |
| user 76 (95 posts) | fold | 5.01 ms | 1.2 ms | 1.66 ms | 0.154 ms | advanced | 95 |
| user 127 (73 posts) | fold | 6 ms | 1.75 ms | 2.51 ms | 0.356 ms | advanced | 73 |
| user 4114 (42 posts) | fold | 5.05 ms | 1.57 ms | 2.22 ms | 0.173 ms | advanced | 42 |
| user 2363 (1 posts) | fold | 2.91 ms | 0.866 ms | 1.81 ms | 0.163 ms | advanced | 1 |
| user 2899 (1 posts) | fold | 3.91 ms | 0.681 ms | 1.13 ms | 0.14 ms | advanced | 1 |
| user 2367 (4 posts) | fold | 2.68 ms | 0.583 ms | 0.983 ms | 0.165 ms | advanced | 4 |
| user 1343 (1 posts) | fold | 3.14 ms | 0.683 ms | 1.11 ms | 0.145 ms | advanced | 1 |
| user 3678 (2 posts) | fold | 3.84 ms | 1.59 ms | 2.23 ms | 0.395 ms | advanced | 2 |
<!-- /store:postgres -->
