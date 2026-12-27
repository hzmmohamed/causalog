# Stage 1: benchmarks

Written by `node bench/run.ts`; times are milliseconds. Cold is the first run on a new store layer, warm the p50 and p99 of the runs after it, cached the runs after one priming run with `Queries.FoldCache.memory()` provided. A tag's feed in stage 1 reads every question and tests the tag in process: the SQL stores can't test a substring, and stage 2 makes tags a list.

<!-- store:memory -->
## memory (filled fresh)

Site coffee, up to 2017-12-31T23:59:59.999Z; commit `d198dcd706`; Linux 6.18.66, 20× 12th Gen Intel(R) Core(TM) i7-12700H, Node v24.22.3.

Import: 4710 UserRegistered, 835 QuestionAsked, 1699 AnswerPosted in 2.65 s (2732 events/s through the commands).

Headline, warm p50 (median over the cases): lineage 1.73 ms · tag 4.8 ms · tag + payload 4.44 ms · fold 1.44 ms.

| Case | Kind | Cold | Warm p50 | Warm p99 | Cached p50 | Cache | Events |
|---|---|---|---|---|---|---|---|
| question 70 (10 answers) | lineage | 5.85 ms | 1.92 ms | 3.34 ms | 0.164 ms | advanced | 11 |
| question 81 (10 answers) | lineage | 2.23 ms | 2.12 ms | 3.37 ms | 0.149 ms | advanced | 11 |
| question 1982 (9 answers) | lineage | 2.15 ms | 2.06 ms | 3.3 ms | 0.116 ms | advanced | 10 |
| question 2186 (9 answers) | lineage | 2.08 ms | 1.7 ms | 2.07 ms | 0.0933 ms | advanced | 10 |
| question 3198 (9 answers) | lineage | 1.94 ms | 1.73 ms | 2.55 ms | 0.112 ms | advanced | 10 |
| question 366 (1 answers) | lineage | 1.91 ms | 1.51 ms | 2.58 ms | 0.0972 ms | advanced | 2 |
| question 1749 (8 answers) | lineage | 1.88 ms | 1.51 ms | 3.2 ms | 0.0838 ms | advanced | 9 |
| question 3715 (2 answers) | lineage | 1.87 ms | 1.65 ms | 3.12 ms | 0.0843 ms | advanced | 3 |
| question 3212 (0 answers) | lineage | 1.86 ms | 1.77 ms | 4.2 ms | 0.088 ms | advanced | 1 |
| question 2429 (0 answers) | lineage | 1.91 ms | 1.79 ms | 2.19 ms | 0.0838 ms | advanced | 1 |
| the newest 30 questions | tag | 5.69 ms | 4.8 ms | 5.44 ms | 0.0916 ms | advanced | 30 |
| tag brewing-process (99 questions) | tag + payload | 5.69 ms | 4.56 ms | 5.86 ms | 0.138 ms | advanced | 99 |
| tag espresso (94 questions) | tag + payload | 5.25 ms | 4.74 ms | 5.9 ms | 0.111 ms | advanced | 94 |
| tag flavor (77 questions) | tag + payload | 4.55 ms | 4.32 ms | 4.72 ms | 0.116 ms | advanced | 77 |
| tag beans (61 questions) | tag + payload | 4.85 ms | 4.31 ms | 4.8 ms | 0.111 ms | advanced | 61 |
| tag ground-coffee (59 questions) | tag + payload | 4.24 ms | 4.53 ms | 5.05 ms | 0.116 ms | advanced | 59 |
| tag steamed-milk (11 questions) | tag + payload | 4.56 ms | 4.29 ms | 4.89 ms | 0.114 ms | advanced | 11 |
| tag induction (3 questions) | tag + payload | 4.29 ms | 4.44 ms | 5.11 ms | 0.114 ms | advanced | 3 |
| tag technique (2 questions) | tag + payload | 4.86 ms | 4.66 ms | 5.1 ms | 0.118 ms | advanced | 2 |
| tag quality (7 questions) | tag + payload | 4.57 ms | 4.48 ms | 5.15 ms | 0.123 ms | advanced | 7 |
| tag freshness (1 questions) | tag + payload | 4.3 ms | 4.21 ms | 4.88 ms | 0.106 ms | advanced | 1 |
| user 1848 (136 posts) | fold | 3.69 ms | 2.14 ms | 2.86 ms | 0.065 ms | advanced | 136 |
| user 262 (101 posts) | fold | 2.19 ms | 1.81 ms | 2.32 ms | 0.064 ms | advanced | 101 |
| user 76 (95 posts) | fold | 2.13 ms | 1.79 ms | 2.18 ms | 0.0695 ms | advanced | 95 |
| user 127 (73 posts) | fold | 1.85 ms | 1.79 ms | 2.37 ms | 0.0721 ms | advanced | 73 |
| user 4114 (42 posts) | fold | 2.06 ms | 1.44 ms | 1.73 ms | 0.0628 ms | advanced | 42 |
| user 2363 (1 posts) | fold | 1.61 ms | 1.12 ms | 1.36 ms | 0.0603 ms | advanced | 1 |
| user 96 (1 posts) | fold | 1.56 ms | 1.29 ms | 1.78 ms | 0.062 ms | advanced | 1 |
| user 4485 (4 posts) | fold | 1.57 ms | 1.42 ms | 2.08 ms | 0.0594 ms | advanced | 4 |
| user 1356 (1 posts) | fold | 1.78 ms | 1.19 ms | 1.63 ms | 0.0591 ms | advanced | 1 |
| user 3784 (2 posts) | fold | 1.86 ms | 1.63 ms | 1.91 ms | 0.0557 ms | advanced | 2 |
<!-- /store:memory -->

<!-- store:sqlite -->
## sqlite (filled fresh)

Site coffee, up to 2017-12-31T23:59:59.999Z; commit `d198dcd706`; Linux 6.18.66, 20× 12th Gen Intel(R) Core(TM) i7-12700H, Node v24.22.3.

Import: 4710 UserRegistered, 835 QuestionAsked, 1699 AnswerPosted in 34.2 s (212 events/s through the commands).

Headline, warm p50 (median over the cases): lineage 3.01 ms · tag 18.6 ms · tag + payload 15.1 ms · fold 6.47 ms.

| Case | Kind | Cold | Warm p50 | Warm p99 | Cached p50 | Cache | Events |
|---|---|---|---|---|---|---|---|
| question 70 (10 answers) | lineage | 6.99 ms | 3.83 ms | 10.4 ms | 0.256 ms | advanced | 11 |
| question 81 (10 answers) | lineage | 3.31 ms | 3.17 ms | 6.94 ms | 0.2 ms | advanced | 11 |
| question 1982 (9 answers) | lineage | 3.24 ms | 3.21 ms | 3.64 ms | 0.188 ms | advanced | 10 |
| question 2186 (9 answers) | lineage | 3.24 ms | 3.12 ms | 4.01 ms | 0.176 ms | advanced | 10 |
| question 3198 (9 answers) | lineage | 3.38 ms | 3.01 ms | 3.56 ms | 0.175 ms | advanced | 10 |
| question 366 (1 answers) | lineage | 3.02 ms | 2.94 ms | 4.76 ms | 0.199 ms | advanced | 2 |
| question 1749 (8 answers) | lineage | 3.2 ms | 3.17 ms | 3.85 ms | 0.156 ms | advanced | 9 |
| question 3715 (2 answers) | lineage | 2.9 ms | 2.87 ms | 3.58 ms | 0.145 ms | advanced | 3 |
| question 3212 (0 answers) | lineage | 3.03 ms | 2.64 ms | 2.97 ms | 0.133 ms | advanced | 1 |
| question 2429 (0 answers) | lineage | 2.93 ms | 2.72 ms | 3.15 ms | 0.136 ms | advanced | 1 |
| the newest 30 questions | tag | 16.2 ms | 18.6 ms | 34.1 ms | 0.135 ms | advanced | 30 |
| tag brewing-process (99 questions) | tag + payload | 15.1 ms | 18.2 ms | 34.6 ms | 0.164 ms | advanced | 99 |
| tag espresso (94 questions) | tag + payload | 18 ms | 15.3 ms | 21 ms | 0.431 ms | advanced | 94 |
| tag flavor (77 questions) | tag + payload | 14.3 ms | 15 ms | 23.2 ms | 0.162 ms | advanced | 77 |
| tag beans (61 questions) | tag + payload | 14.2 ms | 15.8 ms | 35 ms | 0.422 ms | advanced | 61 |
| tag ground-coffee (59 questions) | tag + payload | 33.6 ms | 29.6 ms | 34.9 ms | 0.404 ms | advanced | 59 |
| tag steamed-milk (11 questions) | tag + payload | 29.8 ms | 15.1 ms | 32.9 ms | 0.18 ms | advanced | 11 |
| tag induction (3 questions) | tag + payload | 15.3 ms | 15 ms | 18 ms | 0.17 ms | advanced | 3 |
| tag technique (2 questions) | tag + payload | 18 ms | 14.8 ms | 23.4 ms | 0.186 ms | advanced | 2 |
| tag quality (7 questions) | tag + payload | 14.9 ms | 14.8 ms | 32.4 ms | 0.153 ms | advanced | 7 |
| tag freshness (1 questions) | tag + payload | 15.1 ms | 16.3 ms | 21 ms | 0.142 ms | advanced | 1 |
| user 1848 (136 posts) | fold | 9.2 ms | 6.98 ms | 10.2 ms | 0.119 ms | advanced | 136 |
| user 262 (101 posts) | fold | 7 ms | 6.88 ms | 7.49 ms | 0.123 ms | advanced | 101 |
| user 76 (95 posts) | fold | 6.99 ms | 6.72 ms | 7.16 ms | 0.11 ms | advanced | 95 |
| user 127 (73 posts) | fold | 6.76 ms | 6.8 ms | 9.46 ms | 0.123 ms | advanced | 73 |
| user 4114 (42 posts) | fold | 6.85 ms | 6.47 ms | 7.14 ms | 0.113 ms | advanced | 42 |
| user 2363 (1 posts) | fold | 6.42 ms | 6.33 ms | 6.98 ms | 0.123 ms | advanced | 1 |
| user 96 (1 posts) | fold | 7.03 ms | 6.17 ms | 6.78 ms | 0.103 ms | advanced | 1 |
| user 4485 (4 posts) | fold | 7.19 ms | 6.4 ms | 6.72 ms | 0.106 ms | advanced | 4 |
| user 1356 (1 posts) | fold | 6.5 ms | 6.28 ms | 6.64 ms | 0.095 ms | advanced | 1 |
| user 3784 (2 posts) | fold | 6.56 ms | 6.52 ms | 7.23 ms | 0.121 ms | advanced | 2 |
<!-- /store:sqlite -->

<!-- store:postgres -->
## postgres

Site coffee, up to 2017-12-31T23:59:59.999Z; commit `d198dcd706`; Linux 6.18.66, 20× 12th Gen Intel(R) Core(TM) i7-12700H, Node v24.22.3, PostgreSQL 16.15.

Import: 4710 UserRegistered, 835 QuestionAsked, 1699 AnswerPosted in 17.4 s (416 events/s through the commands).

Headline, warm p50 (median over the cases): lineage 1.95 ms · tag 17.6 ms · tag + payload 16.1 ms · fold 1.93 ms.

| Case | Kind | Cold | Warm p50 | Warm p99 | Cached p50 | Cache | Events |
|---|---|---|---|---|---|---|---|
| question 70 (10 answers) | lineage | 12.4 ms | 2.44 ms | 5.35 ms | 0.813 ms | advanced | 11 |
| question 81 (10 answers) | lineage | 5.46 ms | 2.6 ms | 3.12 ms | 0.416 ms | advanced | 11 |
| question 1982 (9 answers) | lineage | 6.05 ms | 2.57 ms | 4.75 ms | 0.67 ms | advanced | 10 |
| question 2186 (9 answers) | lineage | 3.77 ms | 2.11 ms | 2.95 ms | 0.546 ms | advanced | 10 |
| question 3198 (9 answers) | lineage | 5.86 ms | 2.46 ms | 2.87 ms | 0.627 ms | advanced | 10 |
| question 366 (1 answers) | lineage | 4.3 ms | 1.77 ms | 2.37 ms | 0.554 ms | advanced | 2 |
| question 1749 (8 answers) | lineage | 3.28 ms | 1.52 ms | 2.41 ms | 0.25 ms | advanced | 9 |
| question 3715 (2 answers) | lineage | 5.26 ms | 1.79 ms | 2.22 ms | 0.524 ms | advanced | 3 |
| question 3212 (0 answers) | lineage | 4.78 ms | 1.95 ms | 2.18 ms | 0.595 ms | advanced | 1 |
| question 2429 (0 answers) | lineage | 5.05 ms | 1.51 ms | 2.13 ms | 0.581 ms | advanced | 1 |
| the newest 30 questions | tag | 34.3 ms | 17.6 ms | 34.3 ms | 0.533 ms | advanced | 30 |
| tag brewing-process (99 questions) | tag + payload | 18.5 ms | 16.1 ms | 28.7 ms | 0.693 ms | advanced | 99 |
| tag espresso (94 questions) | tag + payload | 15.2 ms | 15.7 ms | 25.8 ms | 0.668 ms | advanced | 94 |
| tag flavor (77 questions) | tag + payload | 21 ms | 18.5 ms | 30.3 ms | 0.589 ms | advanced | 77 |
| tag beans (61 questions) | tag + payload | 25.2 ms | 14 ms | 30.5 ms | 0.6 ms | advanced | 61 |
| tag ground-coffee (59 questions) | tag + payload | 29.7 ms | 15.1 ms | 26.5 ms | 0.65 ms | advanced | 59 |
| tag steamed-milk (11 questions) | tag + payload | 29.7 ms | 16.9 ms | 27.1 ms | 0.348 ms | advanced | 11 |
| tag induction (3 questions) | tag + payload | 32.9 ms | 16.3 ms | 29.5 ms | 0.614 ms | advanced | 3 |
| tag technique (2 questions) | tag + payload | 15.2 ms | 16 ms | 41.7 ms | 0.531 ms | advanced | 2 |
| tag quality (7 questions) | tag + payload | 15.7 ms | 18 ms | 29.4 ms | 0.606 ms | advanced | 7 |
| tag freshness (1 questions) | tag + payload | 26.2 ms | 18.4 ms | 29.8 ms | 0.645 ms | advanced | 1 |
| user 1848 (136 posts) | fold | 9.44 ms | 2.06 ms | 4.68 ms | 0.531 ms | advanced | 136 |
| user 262 (101 posts) | fold | 5.62 ms | 2.7 ms | 3.51 ms | 0.564 ms | advanced | 101 |
| user 76 (95 posts) | fold | 7.59 ms | 2.52 ms | 2.9 ms | 0.577 ms | advanced | 95 |
| user 127 (73 posts) | fold | 7.07 ms | 2.84 ms | 3.61 ms | 0.563 ms | advanced | 73 |
| user 4114 (42 posts) | fold | 5.82 ms | 2.25 ms | 2.53 ms | 0.358 ms | advanced | 42 |
| user 2363 (1 posts) | fold | 4.23 ms | 1.57 ms | 2.27 ms | 0.566 ms | advanced | 1 |
| user 96 (1 posts) | fold | 4.19 ms | 1.92 ms | 2.33 ms | 0.494 ms | advanced | 1 |
| user 4485 (4 posts) | fold | 5.38 ms | 1.76 ms | 2.04 ms | 0.535 ms | advanced | 4 |
| user 1356 (1 posts) | fold | 5.69 ms | 1.93 ms | 2.28 ms | 0.532 ms | advanced | 1 |
| user 3784 (2 posts) | fold | 3.14 ms | 1.65 ms | 2.47 ms | 0.532 ms | advanced | 2 |
<!-- /store:postgres -->
