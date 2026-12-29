'use strict';
const crypto = require('crypto');

// SHA-256 hashes of known shipped demo/default database passwords
// Well-known defaults only. Add the digest of any default you have ever used.
const KNOWN_DEFAULT_HASHES = new Set([
  crypto.createHash('sha256').update('postgres').digest('hex'),
  crypto.createHash('sha256').update('password').digest('hex'),
  crypto.createHash('sha256').update('changeme').digest('hex'),
  crypto.createHash('sha256').update('wren').digest('hex'),
  crypto.createHash('sha256').update('admin').digest('hex'),
]);

module.exports = {
  key: 'default_credentials_rotated',
  category: 'access',
  title: 'Database credentials rotated',
  description: 'Checks whether the database password matches any known shipped demo default. Warns if credentials appear unchanged since initial setup.',
  async run() {
    const pgPass = process.env.PG_PASSWORD || '';

    if (!pgPass) {
      return {
        status: 'warn',
        finding: 'PG_PASSWORD is not set in environment. Unable to verify credential rotation.',
        remediation: 'Ensure PG_PASSWORD is set in your container environment.',
        evidence: {},
      };
    }

    const hash = crypto.createHash('sha256').update(pgPass).digest('hex');

    if (KNOWN_DEFAULT_HASHES.has(hash)) {
      return {
        status: 'warn',
        finding: 'Database password matches a known shipped demo default. If this system holds real data, the password should be changed from the demo value.',
        remediation: 'Change PG_PASSWORD in your .env files and update the PostgreSQL user password: docker exec wren-postgres psql -U wren -c "ALTER USER wren PASSWORD \'your-new-strong-password\';" Then restart all Wren containers.',
        evidence: { is_default: true },
      };
    }

    if (pgPass.length < 12) {
      return {
        status: 'warn',
        finding: `Database password is only ${pgPass.length} characters. A minimum of 12 characters is recommended.`,
        remediation: 'Use a longer password with mixed case, numbers and symbols.',
        evidence: { length: pgPass.length },
      };
    }

    return {
      status: 'pass',
      finding: 'Database password is set and does not match any known demo default.',
      remediation: null,
      evidence: { length: pgPass.length },
    };
  },
};
