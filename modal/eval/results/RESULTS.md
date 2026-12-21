# TimesFM band audit, 2026-12-21: results

Verdict: **correctly configured, no edge.** The main comparison fixed in `PREREGISTRATION.md`
(TimesFM 2.5, a week of context, against the log-odds random walk; 30 and 120 minutes pooled;
4,287 moments on 310 markets) came out at **+1.2% [-2.0%, +5.8%]** pinball loss: the interval
contains zero and its centre is on the wrong side. The trade gate stays on the random walk.

Negative = the model is better. Everything below the first table is exploratory.
`markets.txt` lists the 310 markets; `report-n14.json` and `extras-n14.json` hold every number.

Not the same sample as P09 (its script and market list were not committed): P09 cut the
prices at resolution, this run keeps them, so its "before" is not P09's -1.1%.

## Main comparison and the shipped setup on the same moments

| | n (markets) | coverage, model / random walk | half-width in points, model / random walk | pinball loss, model vs random walk (95%) |
|---|---|---|---|---|
| **main: 2.5, 2,048 points of context** | 8,574 (310) | 76.7% / 84.2% | 1.05 / 1.53 | +1.2% [-2.0%, +5.8%] |
| before: 2.5 as shipped, 512 points | 8,574 (310) | 75.0% / 84.2% | 1.03 / 1.53 | +2.5% [-1.4%, +7.6%] |
| exploratory: 2.5 on raw prices | 8,574 (310) | 77.2% / 84.2% | 1.05 / 1.53 | +3.3% [-1.1%, +9.2%] |
| exploratory: TimesFM 3.0 (non-commercial weights) | 8,574 (310) | 78.0% / 84.2% | 1.09 / 1.53 | +0.4% [-2.5%, +4.5%] |

## Segments

### ctx2048

| | n (markets) | coverage, model / random walk | half-width in points, model / random walk | pinball loss, model vs random walk (95%) |
|---|---|---|---|---|
| all | 8,574 (310) | 76.7% / 84.2% | 1.05 / 1.53 | +1.2% [-2.0%, +5.8%] |
| 30 min | 4,287 (310) | 79.3% / 86.7% | 0.66 / 1.02 | -0.1% [-3.4%, +3.9%] |
| 120 min | 4,287 (310) | 74.0% / 81.7% | 1.43 / 2.04 | +1.7% [-1.8%, +6.9%] |
| price 10-90c | 4,244 (197) | 76.3% / 83.5% | 1.84 / 2.64 | +1.8% [-1.6%, +6.9%] |
| price outside 10-90c | 4,330 (216) | 77.0% / 84.9% | 0.27 / 0.45 | -3.6% [-7.3%, +0.3%] |
| open, busier half by 24h volume | 4,064 (147) | 76.2% / 83.3% | 0.89 / 1.31 | +2.4% [-1.5%, +8.0%] |
| open, quieter half | 4,034 (146) | 78.0% / 85.6% | 1.01 / 1.54 | -0.6% [-4.4%, +4.7%] |
| closed since | 476 (17) | 69.3% / 80.3% | 2.66 / 3.31 | +4.1% [-0.4%, +11.7%] |
| under 72 h to end date | 862 (66) | 67.3% / 76.3% | 2.93 / 3.99 | +4.1% [-5.3%, +12.6%] |
| 72 h or more to end date | 7,712 (302) | 77.7% / 85.1% | 0.84 / 1.25 | -0.1% [-2.5%, +2.5%] |
| price moved within 2 h | 4,780 (296) | 63.8% / 74.7% | 1.62 / 2.31 | +2.4% [-0.8%, +6.9%] |
| price unchanged after 2 h | 3,794 (291) | 92.9% / 96.2% | 0.33 / 0.54 | -19.2% [-25.1%, -13.7%] |
| history completely flat | 614 (68) | 83.1% / 83.6% | 0.00 / 0.10 | -26.6% [-44.6%, -10.5%] |
| history with at least one change | 7,960 (306) | 76.2% / 84.3% | 1.13 / 1.64 | +1.3% [-1.9%, +5.9%] |

shares of the difference from q10, q50, q90: -0.8%, +2.1%, -0.1%

### raw

| | n (markets) | coverage, model / random walk | half-width in points, model / random walk | pinball loss, model vs random walk (95%) |
|---|---|---|---|---|
| all | 8,574 (310) | 77.2% / 84.2% | 1.05 / 1.53 | +3.3% [-1.1%, +9.2%] |
| 30 min | 4,287 (310) | 80.5% / 86.7% | 0.69 / 1.02 | +0.7% [-4.6%, +6.8%] |
| 120 min | 4,287 (310) | 74.0% / 81.7% | 1.41 / 2.04 | +4.4% [-0.3%, +10.3%] |
| price 10-90c | 4,244 (197) | 74.3% / 83.5% | 1.81 / 2.64 | +3.8% [-0.7%, +9.7%] |
| price outside 10-90c | 4,330 (216) | 80.1% / 84.9% | 0.31 / 0.45 | -0.6% [-6.9%, +7.1%] |
| open, busier half by 24h volume | 4,064 (147) | 77.3% / 83.3% | 0.89 / 1.31 | +3.9% [-0.3%, +9.7%] |
| open, quieter half | 4,034 (146) | 77.5% / 85.6% | 1.00 / 1.54 | +1.8% [-3.7%, +9.1%] |
| closed since | 476 (17) | 74.8% / 80.3% | 2.79 / 3.31 | +7.3% [+3.6%, +13.4%] |
| under 72 h to end date | 862 (66) | 72.0% / 76.3% | 2.98 / 3.99 | +6.6% [-5.2%, +17.2%] |
| 72 h or more to end date | 7,712 (302) | 77.8% / 85.1% | 0.83 / 1.25 | +1.9% [-1.8%, +5.7%] |
| price moved within 2 h | 4,780 (296) | 63.4% / 74.7% | 1.63 / 2.31 | +4.5% [+0.2%, +9.6%] |
| price unchanged after 2 h | 3,794 (291) | 94.7% / 96.2% | 0.32 / 0.54 | -17.4% [-24.2%, -9.0%] |
| history completely flat | 614 (68) | 97.9% / 83.6% | 0.00 / 0.10 | -49.2% [-71.2%, -27.6%] |
| history with at least one change | 7,960 (306) | 75.7% / 84.3% | 1.13 / 1.64 | +3.5% [-0.9%, +9.1%] |

shares of the difference from q10, q50, q90: -0.8%, +3.2%, +0.9%

### shipped

| | n (markets) | coverage, model / random walk | half-width in points, model / random walk | pinball loss, model vs random walk (95%) |
|---|---|---|---|---|
| all | 8,574 (310) | 75.0% / 84.2% | 1.03 / 1.53 | +2.5% [-1.4%, +7.6%] |
| 30 min | 4,287 (310) | 78.7% / 86.7% | 0.67 / 1.02 | +0.5% [-4.6%, +6.0%] |
| 120 min | 4,287 (310) | 71.3% / 81.7% | 1.39 / 2.04 | +3.4% [-0.7%, +8.6%] |
| price 10-90c | 4,244 (197) | 74.2% / 83.5% | 1.80 / 2.64 | +3.2% [-0.9%, +8.5%] |
| price outside 10-90c | 4,330 (216) | 75.8% / 84.9% | 0.27 / 0.45 | -2.5% [-6.9%, +3.0%] |
| open, busier half by 24h volume | 4,064 (147) | 74.4% / 83.3% | 0.88 / 1.31 | +3.1% [-0.8%, +8.6%] |
| open, quieter half | 4,034 (146) | 76.5% / 85.6% | 0.99 / 1.54 | +1.0% [-3.7%, +7.5%] |
| closed since | 476 (17) | 67.2% / 80.3% | 2.65 / 3.31 | +6.6% [+0.5%, +14.5%] |
| under 72 h to end date | 862 (66) | 65.0% / 76.3% | 2.87 / 3.99 | +5.8% [-6.7%, +14.6%] |
| 72 h or more to end date | 7,712 (302) | 76.1% / 85.1% | 0.82 / 1.25 | +1.1% [-2.0%, +4.5%] |
| price moved within 2 h | 4,780 (296) | 61.8% / 74.7% | 1.60 / 2.31 | +3.8% [+0.1%, +8.5%] |
| price unchanged after 2 h | 3,794 (291) | 91.5% / 96.2% | 0.30 / 0.54 | -19.4% [-25.7%, -13.5%] |
| history completely flat | 614 (68) | 83.2% / 83.6% | 0.00 / 0.10 | -28.2% [-47.2%, -11.4%] |
| history with at least one change | 7,960 (306) | 74.3% / 84.3% | 1.11 / 1.64 | +2.6% [-1.3%, +7.5%] |

shares of the difference from q10, q50, q90: -0.7%, +2.8%, +0.4%

### v3

| | n (markets) | coverage, model / random walk | half-width in points, model / random walk | pinball loss, model vs random walk (95%) |
|---|---|---|---|---|
| all | 8,574 (310) | 78.0% / 84.2% | 1.09 / 1.53 | +0.4% [-2.5%, +4.5%] |
| 30 min | 4,287 (310) | 79.7% / 86.7% | 0.66 / 1.02 | -0.2% [-3.8%, +4.0%] |
| 120 min | 4,287 (310) | 76.3% / 81.7% | 1.53 / 2.04 | +0.7% [-2.6%, +4.9%] |
| price 10-90c | 4,244 (197) | 76.9% / 83.5% | 1.92 / 2.64 | +1.0% [-2.4%, +5.7%] |
| price outside 10-90c | 4,330 (216) | 79.0% / 84.9% | 0.29 / 0.45 | -4.0% [-8.2%, -0.1%] |
| open, busier half by 24h volume | 4,064 (147) | 78.0% / 83.3% | 0.96 / 1.31 | +0.4% [-3.1%, +4.2%] |
| open, quieter half | 4,034 (146) | 79.3% / 85.6% | 1.04 / 1.54 | -0.5% [-4.9%, +5.8%] |
| closed since | 476 (17) | 66.4% / 80.3% | 2.68 / 3.31 | +4.8% [+1.0%, +9.5%] |
| under 72 h to end date | 862 (66) | 67.5% / 76.3% | 2.98 / 3.99 | +4.1% [-7.5%, +10.3%] |
| 72 h or more to end date | 7,712 (302) | 79.1% / 85.1% | 0.88 / 1.25 | -1.1% [-3.6%, +1.5%] |
| price moved within 2 h | 4,780 (296) | 64.7% / 74.7% | 1.67 / 2.31 | +1.2% [-1.8%, +5.0%] |
| price unchanged after 2 h | 3,794 (291) | 94.7% / 96.2% | 0.38 / 0.54 | -12.0% [-19.0%, -4.7%] |
| history completely flat | 614 (68) | 83.2% / 83.6% | 0.00 / 0.10 | -28.2% [-47.2%, -11.4%] |
| history with at least one change | 7,960 (306) | 77.6% / 84.3% | 1.18 / 1.64 | +0.6% [-2.4%, +4.5%] |

shares of the difference from q10, q50, q90: -1.2%, +1.9%, -0.3%

## Horizon sweep and two variants (exploratory)

The last two rows of each table: the model's band moved onto the last price, and the model against a random walk whose width was fitted to 80% coverage on the first half of the days (scored on the second half).

### ctx2048 (exploratory)

| | n (markets) | coverage, model / random walk | half-width in points, model / random walk | pinball loss, model vs random walk (95%) |
|---|---|---|---|---|
| 5 min | 4,287 (310) | 86.9% / 89.5% | 0.32 / 0.42 | -3.2% [-5.7%, -0.6%] |
| 15 min | 4,287 (310) | 83.3% / 88.4% | 0.48 / 0.72 | -1.3% [-3.7%, +1.0%] |
| 30 min | 4,287 (310) | 79.3% / 86.7% | 0.66 / 1.02 | -0.1% [-3.4%, +3.9%] |
| 60 min | 4,286 (310) | 76.9% / 84.5% | 0.96 / 1.44 | -0.7% [-3.0%, +1.7%] |
| 120 min | 4,287 (310) | 74.0% / 81.7% | 1.43 / 2.04 | +1.7% [-1.8%, +6.9%] |
| 240 min | 3,958 (310) | 70.0% / 78.3% | 2.11 / 2.85 | +0.8% [-1.3%, +3.7%] |
| model width around the last price | 8,574 (310) | 77.8% / 84.2% | 1.04 / 1.53 | -2.3% [-4.2%, -0.1%] |
| against a walk fitted to 80% on the first half of the days | 4,534 (303) | 74.1% / 71.2% | 1.50 / 1.34 | +1.6% [-1.9%, +6.0%] |
width scale fitted: [0.38, 0.78]

### raw (exploratory)

| | n (markets) | coverage, model / random walk | half-width in points, model / random walk | pinball loss, model vs random walk (95%) |
|---|---|---|---|---|
| 5 min | 4,287 (310) | 87.1% / 89.5% | 0.32 / 0.42 | -3.3% [-5.4%, -1.1%] |
| 15 min | 4,287 (310) | 83.5% / 88.4% | 0.49 / 0.72 | -0.8% [-3.7%, +2.3%] |
| 30 min | 4,287 (310) | 80.5% / 86.7% | 0.69 / 1.02 | +0.7% [-4.6%, +6.8%] |
| 60 min | 4,286 (310) | 77.6% / 84.5% | 0.98 / 1.44 | +1.3% [-1.4%, +4.1%] |
| 120 min | 4,287 (310) | 74.0% / 81.7% | 1.41 / 2.04 | +4.4% [-0.3%, +10.3%] |
| 240 min | 3,958 (310) | 69.2% / 78.3% | 2.06 / 2.85 | +5.3% [+1.9%, +9.8%] |
| model width around the last price | 8,574 (310) | 77.8% / 84.2% | 1.04 / 1.53 | -1.9% [-4.2%, +0.8%] |
| against a walk fitted to 80% on the first half of the days | 4,534 (303) | 73.6% / 71.2% | 1.52 / 1.34 | +4.4% [-0.1%, +9.7%] |
width scale fitted: [0.38, 0.78]

### shipped (exploratory)

| | n (markets) | coverage, model / random walk | half-width in points, model / random walk | pinball loss, model vs random walk (95%) |
|---|---|---|---|---|
| 5 min | 4,287 (310) | 85.1% / 89.5% | 0.31 / 0.42 | -3.2% [-5.4%, -0.8%] |
| 15 min | 4,287 (310) | 81.5% / 88.4% | 0.48 / 0.72 | -0.9% [-3.2%, +1.6%] |
| 30 min | 4,287 (310) | 78.7% / 86.7% | 0.67 / 1.02 | +0.5% [-4.6%, +6.0%] |
| 60 min | 4,286 (310) | 75.5% / 84.5% | 0.95 / 1.44 | +0.8% [-1.7%, +3.5%] |
| 120 min | 4,287 (310) | 71.3% / 81.7% | 1.39 / 2.04 | +3.4% [-0.7%, +8.6%] |
| 240 min | 3,958 (310) | 67.1% / 78.3% | 2.05 / 2.85 | +3.6% [+0.3%, +7.7%] |
| model width around the last price | 8,574 (310) | 77.1% / 84.2% | 1.02 / 1.53 | -2.1% [-4.2%, +0.4%] |
| against a walk fitted to 80% on the first half of the days | 4,534 (303) | 71.8% / 71.2% | 1.48 / 1.34 | +3.3% [-0.5%, +7.9%] |
width scale fitted: [0.38, 0.78]

### v3 (exploratory)

| | n (markets) | coverage, model / random walk | half-width in points, model / random walk | pinball loss, model vs random walk (95%) |
|---|---|---|---|---|
| 5 min | 4,287 (310) | 85.7% / 89.5% | 0.23 / 0.42 | -5.4% [-7.7%, -2.4%] |
| 15 min | 4,287 (310) | 83.1% / 88.4% | 0.43 / 0.72 | -2.1% [-4.7%, +0.4%] |
| 30 min | 4,287 (310) | 79.7% / 86.7% | 0.66 / 1.02 | -0.2% [-3.8%, +4.0%] |
| 60 min | 4,286 (310) | 77.9% / 84.5% | 1.02 / 1.44 | -1.2% [-3.4%, +0.9%] |
| 120 min | 4,287 (310) | 76.3% / 81.7% | 1.53 / 2.04 | +0.7% [-2.6%, +4.9%] |
| 240 min | 3,958 (310) | 72.4% / 78.3% | 2.24 / 2.85 | +1.0% [-2.1%, +4.6%] |
| model width around the last price | 8,574 (310) | 78.6% / 84.2% | 1.09 / 1.53 | -2.4% [-4.3%, +0.3%] |
| against a walk fitted to 80% on the first half of the days | 4,534 (303) | 74.7% / 71.2% | 1.54 / 1.34 | +1.0% [-2.3%, +4.7%] |
width scale fitted: [0.38, 0.78]
