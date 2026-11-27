"""Copy a SQLite backup into the private cloud database without copying login tokens."""
import argparse
from getpass import getpass
import os
from pathlib import Path
import sqlite3
import sys

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from cloud_accounts import CloudAccounts


TABLES = {
    'users': ('id', 'username', 'display_name', 'salt', 'password_hash', 'created'),
    'records': ('user_id', 'sid', 'document', 'updated'),
    'clips': ('user_id', 'sid', 'clip_id', 'audio', 'metadata', 'saved'),
    'engine_states': ('user_id', 'sid', 'mode', 'document', 'updated'),
    'drawn': ('user_id', 'document'),
}


def migrate(source, target):
    imported = {}
    with sqlite3.connect(Path(source).resolve().as_uri()+'?mode=ro', uri=True) as old, target.connect() as db:
        old.execute('BEGIN')
        target.advisory_lock(db, 'account-migration')
        for table, columns in TABLES.items():
            fields = ', '.join(columns)
            params = ', '.join('?' for column in columns)
            for row in old.execute(f'SELECT {fields} FROM {table}'):
                result = db.execute(f'INSERT INTO {table} ({fields}) VALUES ({params}) ON CONFLICT DO NOTHING', row)
                if table == 'users' and result.rowcount == 0:
                    account = db.execute('SELECT id, username, salt, password_hash FROM users WHERE id=?', (row[0],)).fetchone()
                    if account is None or tuple(account) != (row[0], row[1], row[3], row[4]):
                        raise ValueError('An existing cloud account conflicts with an imported account.')
                imported[table] = imported.get(table, 0) + result.rowcount
    return imported


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('backup', type=Path)
    args = parser.parse_args()
    url = os.getenv('DATABASE_URL') or os.getenv('POSTGRES_URL') or getpass('Cloud PostgreSQL connection URL: ')
    try:
        print('Imported rows:', migrate(args.backup, CloudAccounts(url)))
    except Exception as exc:
        # Avoid printing connection details or personal data.
        raise SystemExit(f'Migration failed ({type(exc).__name__}). The records transaction was rolled back.') from None
