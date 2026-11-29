const router = require('express').Router();
const bcrypt = require('bcryptjs');
const jwt = require('jsonwebtoken');
const db = require('../db');
const { auth, admin } = require('../middleware/auth');

// Registro
router.post('/register', async (req, res) => {
  try {
    const { nombre, email, password, telefono } = req.body;
    if (!nombre || !email || !password)
      return res.status(400).json({ error: 'Campos requeridos: nombre, email, password' });

    const existe = await db.query('SELECT id FROM usuarios WHERE email=$1', [email]);
    if (existe.rows.length) return res.status(409).json({ error: 'Email ya registrado' });

    const hash = await bcrypt.hash(password, 10);
    const result = await db.query(
      'INSERT INTO usuarios (nombre, email, password_hash, telefono) VALUES ($1,$2,$3,$4) RETURNING id, nombre, email, rol',
      [nombre, email, hash, telefono]
    );
    const user = result.rows[0];
    const token = jwt.sign({ id: user.id, rol: user.rol }, process.env.JWT_SECRET, { expiresIn: '7d' });
    res.status(201).json({ user, token });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Login (permite email o nombre de usuario)
router.post('/login', async (req, res) => {
  try {
    const { email, usuario, username, password } = req.body;
    const loginIdentificador = (usuario || username || email || '').trim();
    if (!loginIdentificador || !password) {
      return res.status(400).json({ error: 'Ingresa tu usuario/correo y contraseña' });
    }

    const result = await db.query(
      `SELECT * FROM usuarios 
       WHERE (
         LOWER(email) = LOWER($1) 
         OR (usuario IS NOT NULL AND LOWER(usuario) = LOWER($1))
         OR (rol = 'repartidor' AND LOWER(nombre) = LOWER($1))
       ) AND activo=true`,
      [loginIdentificador]
    );
    if (!result.rows.length) return res.status(401).json({ error: 'Credenciales incorrectas' });

    const user = result.rows[0];
    const ok = await bcrypt.compare(password, user.password_hash);
    if (!ok) return res.status(401).json({ error: 'Credenciales incorrectas' });

    const token = jwt.sign({ id: user.id, rol: user.rol }, process.env.JWT_SECRET, { expiresIn: '7d' });
    const { password_hash, ...userSafe } = user;
    res.json({ user: userSafe, token });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Obtener lista de usuarios (solo admins)
router.get('/usuarios', auth, async (req, res) => {
  try {
    if (req.user.rol !== 'admin') {
      const result = await db.query('SELECT id, nombre, email, rol FROM usuarios WHERE id=$1', [req.user.id]);
      return res.json(result.rows);
    }
    const result = await db.query('SELECT id, nombre, email, rol, activo, creado_en FROM usuarios ORDER BY nombre ASC');
    res.json(result.rows);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Cambiar contraseña
router.put('/change-password', auth, async (req, res) => {
  try {
    const { passwordActual, nuevaPassword, usuario_id } = req.body;

    if (!nuevaPassword || nuevaPassword.trim().length < 6) {
      return res.status(400).json({ error: 'La nueva contraseña debe tener al menos 6 caracteres' });
    }

    const targetUserId = (req.user.rol === 'admin' && usuario_id) ? usuario_id : req.user.id;
    const result = await db.query('SELECT * FROM usuarios WHERE id=$1', [targetUserId]);
    if (!result.rows.length) {
      return res.status(404).json({ error: 'Usuario no encontrado' });
    }

    const user = result.rows[0];

    // Si el usuario cambia su propia contraseña, exigir y validar la contraseña actual
    if (targetUserId === req.user.id) {
      if (!passwordActual) {
        return res.status(400).json({ error: 'Debes ingresar tu contraseña actual para confirmar el cambio' });
      }
      const ok = await bcrypt.compare(passwordActual, user.password_hash);
      if (!ok) {
        return res.status(400).json({ error: 'La contraseña actual no es correcta' });
      }
    }

    const newHash = await bcrypt.hash(nuevaPassword.trim(), 10);
    await db.query('UPDATE usuarios SET password_hash=$1 WHERE id=$2', [newHash, targetUserId]);

    res.json({ message: 'Contraseña actualizada correctamente' });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Crear repartidor / despachador (solo con usuario y contraseña, sin necesidad de correo)
router.post('/repartidores', admin, async (req, res) => {
  try {
    const { nombre, usuario, password, telefono } = req.body;
    const userNombre = (nombre || '').trim();
    const userAlias = (usuario || nombre || '').trim().toLowerCase();

    if (!userNombre || !password) {
      return res.status(400).json({ error: 'Nombre de usuario y contraseña son obligatorios' });
    }

    // Verificar si ya existe usuario o nombre
    const existe = await db.query(
      `SELECT id FROM usuarios 
       WHERE (usuario IS NOT NULL AND LOWER(usuario) = LOWER($1))
          OR (rol = 'repartidor' AND LOWER(nombre) = LOWER($2))`,
      [userAlias, userNombre]
    );
    if (existe.rows.length) {
      return res.status(409).json({ error: 'Ya existe un repartidor con este nombre o usuario' });
    }

    const hash = await bcrypt.hash(password.trim(), 10);
    const dummyEmail = `${userAlias.replace(/[^a-z0-9]/g, '') || 'rep'}_${Date.now()}@despacho.local`;

    const result = await db.query(
      `INSERT INTO usuarios (nombre, usuario, email, password_hash, telefono, rol, activo)
       VALUES ($1, $2, $3, $4, $5, 'repartidor', true)
       RETURNING id, nombre, usuario, email, telefono, rol, activo, creado_en`,
      [userNombre, userAlias, dummyEmail, hash, telefono ? telefono.trim() : null]
    );

    res.status(201).json({
      message: 'Repartidor creado exitosamente',
      usuario: result.rows[0]
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Actualizar repartidor (solo administradores)
router.put('/repartidores/:id', admin, async (req, res) => {
  try {
    const { id } = req.params;
    const { nombre, usuario, telefono, password, activo } = req.body;

    const existRes = await db.query('SELECT * FROM usuarios WHERE id = $1', [id]);
    if (!existRes.rows.length) {
      return res.status(404).json({ error: 'Usuario no encontrado' });
    }

    const userAlias = (usuario || nombre || '').trim().toLowerCase();
    if (userAlias) {
      const userCheck = await db.query(
        `SELECT id FROM usuarios 
         WHERE ((usuario IS NOT NULL AND LOWER(usuario) = LOWER($1)) OR (rol = 'repartidor' AND LOWER(nombre) = LOWER($2))) 
           AND id != $3`,
        [userAlias, (nombre || '').trim(), id]
      );
      if (userCheck.rows.length) {
        return res.status(409).json({ error: 'El nombre de usuario ya está en uso' });
      }
    }

    let updateFields = ['nombre = COALESCE($1, nombre)', 'telefono = COALESCE($2, telefono)', 'activo = COALESCE($3, activo)'];
    let params = [nombre ? nombre.trim() : null, telefono ? telefono.trim() : null, activo !== undefined ? activo : null];

    if (userAlias) {
      params.push(userAlias);
      updateFields.push(`usuario = $${params.length}`);
    }

    if (password && password.trim().length >= 4) {
      const newHash = await bcrypt.hash(password.trim(), 10);
      params.push(newHash);
      updateFields.push(`password_hash = $${params.length}`);
    }

    params.push(id);
    const query = `
      UPDATE usuarios 
      SET ${updateFields.join(', ')} 
      WHERE id = $${params.length} 
      RETURNING id, nombre, usuario, email, telefono, rol, activo, creado_en
    `;
    const result = await db.query(query, params);

    res.json({
      message: 'Repartidor actualizado correctamente',
      usuario: result.rows[0]
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Desactivar / eliminar repartidor
router.delete('/repartidores/:id', admin, async (req, res) => {
  try {
    const { id } = req.params;
    // Desactivar usuario
    await db.query('UPDATE usuarios SET activo = false WHERE id = $1', [id]);
    res.json({ message: 'Repartidor desactivado correctamente' });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

module.exports = router;
