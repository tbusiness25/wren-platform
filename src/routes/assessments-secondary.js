// Secondary school assessments — KS3/4/5 markbook + Progress 8
const express = require('express');
const router = express.Router();
const { getPool } = require('../db/pool');
const authenticate = require('../middleware/auth');
const { academicYearOf, todayYmd } = require('../lib/school-calendar'); const thisSchoolYear = () => academicYearOf(todayYmd()); // was the text '2025-2026'

router.use(authenticate);

// GET / — get assessments
router.get('/', async (req, res) => {
  const { child_id, class_group, term, subject, assessment_type, academic_year, key_stage } = req.query;
  try {
    const db = getPool();
    const params = [];
    const conditions = [];
    let pi = 1;
    if (child_id) { conditions.push('a.child_id=$'+pi++); params.push(parseInt(child_id)); }
    if (term) { conditions.push('a.term=$'+pi++); params.push(term); }
    if (subject) { conditions.push('a.subject=$'+pi++); params.push(subject); }
    if (assessment_type) { conditions.push('a.assessment_type=$'+pi++); params.push(assessment_type); }
    if (academic_year) { conditions.push('a.academic_year=$'+pi++); params.push(academic_year); }
    if (class_group) { conditions.push('c.class_group=$'+pi++); params.push(class_group); }
    if (key_stage) { conditions.push('c.key_stage=$'+pi++); params.push(key_stage); }
    const where = conditions.length ? 'WHERE ' + conditions.join(' AND ') : '';
    const { rows } = await db.query(`
      SELECT a.*, c.first_name, c.last_name, c.year_group, c.class_group, c.key_stage,
             s.first_name||' '||s.last_name as assessed_by_name
      FROM assessments_secondary a
      JOIN children c ON c.id=a.child_id
      LEFT JOIN staff s ON s.id=a.assessed_by
      ${where}
      ORDER BY c.year_group, c.last_name, c.first_name, a.subject
    `, params);
    res.json(rows);
  } catch(e) { res.status(500).json({ error: e.message }); }
});

// POST / — record assessment
router.post('/', async (req, res) => {
  const { child_id, term, subject, grade, score, assessment_type, notes, academic_year } = req.body;
  if (!child_id || !subject) return res.status(400).json({ error: 'child_id, subject required' });
  try {
    const db = getPool();
    const { rows } = await db.query(`
      INSERT INTO assessments_secondary (child_id, academic_year, term, subject, grade, score, assessment_type, notes, assessed_by)
      VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)
      RETURNING *
    `, [child_id, academic_year||thisSchoolYear(), term, subject, grade||null, score||null, assessment_type||'formative', notes||null, req.user.id]);
    res.status(201).json(rows[0]);
  } catch(e) { res.status(500).json({ error: e.message }); }
});

// PUT /:id — update
router.put('/:id', async (req, res) => {
  const { grade, score, notes } = req.body;
  try {
    const db = getPool();
    const { rows } = await db.query(
      'UPDATE assessments_secondary SET grade=COALESCE($1,grade), score=COALESCE($2,score), notes=COALESCE($3,notes) WHERE id=$4 RETURNING *',
      [grade, score, notes, req.params.id]
    );
    res.json(rows[0]);
  } catch(e) { res.status(500).json({ error: e.message }); }
});

// GET /progress8 — Attainment 8 for a year group (the address keeps its old name). 30 Dec 2026: it never found a pupil who was in 'Year 11' (it looked
// for '11'), read every grade as nothing, and called a tenth of the total "Progress 8". See src/lib/attainment8.js.
// Uses each pupil's latest grade in each subject this school year, whatever kind of assessment it was. Until something is marked this year, it uses the
// last year with grades in it; every line says which year that is.
const { attainment8 } = require('../lib/attainment8');
router.get('/progress8', async (req, res) => {
  const { academic_year, class_group, year_group } = req.query;
  try {
    const db = getPool(), yg = String(year_group || '11').replace(/^Year\s*/i, '');
    const last = academic_year ? null : (await db.query(`
      SELECT max(a.academic_year) AS y FROM assessments_secondary a JOIN children c ON c.id=a.child_id
       WHERE a.grade IS NOT NULL AND a.academic_year <= $1 AND c.is_active=true AND regexp_replace(c.year_group, '^Year\\s*', '', 'i')=$2
    `, [thisSchoolYear(), yg])).rows[0];
    const ay = academic_year || (last && last.y) || thisSchoolYear();
    const { rows } = await db.query(`
      SELECT c.id, c.first_name, c.last_name, c.class_group, json_object_agg(a.subject, a.grade) AS grades
      FROM children c
      JOIN (SELECT DISTINCT ON (child_id, subject) child_id, subject, grade FROM assessments_secondary
             WHERE academic_year=$1 AND grade IS NOT NULL ORDER BY child_id, subject, created_at DESC, id DESC) a ON a.child_id=c.id
      WHERE c.is_active=true AND regexp_replace(c.year_group, '^Year\\s*', '', 'i')=$2 AND ($3::text IS NULL OR c.class_group=$3)
      GROUP BY c.id, c.first_name, c.last_name, c.class_group
      ORDER BY c.last_name, c.first_name
    `, [ay, yg, class_group || null]);
    res.json(rows.map((p) => ({ ...p, academic_year: ay, ...attainment8(p.grades) })));
  } catch(e) { res.status(500).json({ error: e.message }); }
});

module.exports = router;
