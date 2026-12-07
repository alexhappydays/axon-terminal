#!/usr/bin/env python3
"""Reproduces the historical findings in docs/SOLANA_MEMECOIN.md from the MELT / MemeTrans dataset.

Usage:
    git clone --depth 1 https://github.com/git-disl/MELT.git
    pip install pandas numpy
    python3 scripts/melt_analysis.py path/to/MELT

Uses only files in the MELT repository itself (no Google Drive downloads needed).
"""
import sys
import numpy as np
import pandas as pd

root = sys.argv[1] if len(sys.argv) > 1 else 'MELT'
L = pd.read_csv(f'{root}/data/label/label.csv')
M = pd.read_json(f'{root}/data/memecoin/metadata.jsonl', lines=True)
C = pd.read_json(f'{root}/data/memecoin/memecoin_list.jsonl', lines=True, convert_dates=False)

lo, hi = L.return_ratio.quantile([.01, .99])
L['rc'] = L.return_ratio.clip(lo, hi)  # a few corrupt records reach +38,000,000x
agg = dict(n=('label', 'size'), high=('label', lambda x: (x == 'high').mean()), median=('return_ratio', 'median'),
           capped_mean=('rc', 'mean'), win=('return_ratio', lambda x: (x > 0).mean()))

print('tokens', len(L), '| label shares', L.label.value_counts(normalize=True).round(4).to_dict())
r = L.return_ratio
print(f'buy at migration, sell within 1h: median {r.median():.3f}, profitable {(r > 0).mean():.3f}, lose >50% {(r < -.5).mean():.3f}, capped mean {L.rc.mean():.3f}')
print(f'traded >=12% below migration price within 20 min: {(L.min_ratio < .88).mean():.3f}')
for s in [.12, .2, .3, .5]:
    ret = np.where(L.min_ratio < 1 - s, -s, L.rc)
    print(f'  naive {int(s*100)}% stop (no gap, no fees): mean {ret.mean():.3f}, win {np.mean(ret > 0):.3f}')

L['bucket'] = pd.cut(L.min_ratio, [0, .3, .5, .7, .88, 10], labels=['<0.3', '0.3-0.5', '0.5-0.7', '0.7-0.88', '>=0.88'])
print('\nby lowest price in first 20 min (overlaps the 1h window: partly mechanical)')
print(L.groupby('bucket', observed=True).agg(**agg).round(3).to_string())

M['n_social'] = M[['twitter', 'website', 'telegram']].notna().sum(axis=1)
D = L.merge(M, left_on='mint_address', right_on='address')
print('\nsocial links (tokens with metadata)')
for col in ['twitter', 'website', 'telegram']:
    a, b = D[D[col].notna()], D[D[col].isna()]
    print(f'  {col}: with high-risk {a.label.eq("high").mean():.3f} | without {b.label.eq("high").mean():.3f}')

T = L.merge(C[['token_address', 'timestamp']], left_on='mint_address', right_on='token_address')
T['timestamp'] = T.timestamp.astype('int64')
T['hour'] = pd.to_datetime(T.timestamp, unit='s').dt.hour
print('\nby launch hour (UTC, 4h buckets)')
print(T.groupby(T.hour // 4 * 4).agg(**agg).round(3).to_string())

S = pd.read_csv(f'{root}/data/feat/sol_hourly.txt', sep='\t', header=None, names=['ts', 'px']).sort_values('ts')
S['r24'] = S.px.pct_change(24)
J = pd.merge_asof(T.sort_values('timestamp'), S[['ts', 'r24']], left_on='timestamp', right_on='ts')
J['sol'] = pd.cut(J.r24, [-1, -.05, 0, .05, 1], labels=['<-5%', '-5..0%', '0..+5%', '>+5%'])
print('\nby SOL 24h trend at launch')
print(J.groupby('sol', observed=True).agg(**agg).round(3).to_string())
