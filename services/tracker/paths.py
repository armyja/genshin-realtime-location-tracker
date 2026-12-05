# -*- coding: utf-8 -*-
"""Resolve paths in the monorepo and user-local data directories."""
import os

HERE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.dirname(os.path.dirname(HERE))

YSMAP_DIR = os.environ.get('YSMAP_DIR') or os.path.join(ROOT, 'services', 'point-api')
DB = os.environ.get('YSMAP_DB') or os.path.join(YSMAP_DIR, 'data', 'ysmap.db')

# Matching indexes are user-provided local data and are never included in the repository.
CV_DIR = os.environ.get('CVAUTOTRACK_DIR') or os.path.join(HERE, '_cvautotrack')
CACHE_XML = os.environ.get('CVAUTOTRACK_CACHE') or os.path.join(CV_DIR, 'cvAutoTrack_Cache.xml')
CACHE_FAISS = os.environ.get('CVAUTOTRACK_FAISS') or os.path.join(CV_DIR, 'cvAutoTrack_Cache.faiss')

TILES = os.environ.get('MHY_TILES_DIR') or os.path.join(HERE, '_mhytiles')
