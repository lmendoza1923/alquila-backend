const router = require('express').Router();
const db = require('../db');
const { auth, admin } = require('../middleware/auth');

/**
 * Obtener reservas asignadas / programadas para despacho
 * Accesible para repartidores (sus asignaciones) y admins (todas)
 */
router.get('/entregas', auth, async (req, res) => {
  try {
    const { fecha, filtro, repartidor_id } = req.query;
    const esAdmin = req.user.rol === 'admin';
    const userId = req.user.id;

    let whereConditions = ["r.estado != 'cancelada'"];
    let params = [];

    // Filtro por repartidor
    if (!esAdmin) {
      params.push(userId);
      whereConditions.push(`(r.repartidor_entrega_id = $${params.length} OR r.repartidor_retiro_id = $${params.length})`);
    } else if (repartidor_id && repartidor_id !== 'todos') {
      params.push(repartidor_id);
      whereConditions.push(`(r.repartidor_entrega_id = $${params.length} OR r.repartidor_retiro_id = $${params.length})`);
    }

    // Filtro por fecha (por defecto hoy, o fecha específica si se pasa)
    if (fecha) {
      params.push(fecha);
      const pIdx = params.length;
      // Una reserva aplica si inicia en esa fecha (entrega) o termina en esa fecha (retiro) o está activa
      if (filtro === 'entrega') {
        whereConditions.push(`r.fecha_inicio = $${pIdx}`);
      } else if (filtro === 'retiro') {
        whereConditions.push(`r.fecha_fin = $${pIdx}`);
      } else {
        whereConditions.push(`(r.fecha_inicio = $${pIdx} OR r.fecha_fin = $${pIdx} OR ($${pIdx} >= r.fecha_inicio AND $${pIdx} <= r.fecha_fin))`);
      }
    }

    const whereClause = whereConditions.length ? 'WHERE ' + whereConditions.join(' AND ') : '';

    const query = `
      SELECT r.*,
             u1.nombre AS repartidor_entrega_nombre,
             u1.telefono AS repartidor_entrega_telefono,
             u2.nombre AS repartidor_retiro_nombre,
             u2.telefono AS repartidor_retiro_telefono,
             COALESCE(
               (SELECT json_agg(h.* ORDER BY h.fecha_hora ASC)
                FROM reserva_despacho_historial h 
                WHERE h.reserva_id = r.id),
               '[]'::json
             ) AS historial_despacho,
             COALESCE(
               json_agg(
                 json_build_object(
                   'mueble_id', ri.mueble_id,
                   'combo_id', ri.combo_id,
                   'nombre', COALESCE(ri.nombre, m.nombre, c.nombre),
                   'mueble', COALESCE(ri.nombre, m.nombre, c.nombre),
                   'cantidad', ri.cantidad,
                   'componentes', (
                     SELECT COALESCE(json_agg(
                       json_build_object(
                         'mueble_id', rci.mueble_id,
                         'nombre', m2.nombre,
                         'cantidad', rci.cantidad
                       )
                     ), '[]')
                     FROM reserva_combo_items rci
                     JOIN muebles m2 ON m2.id = rci.mueble_id
                     WHERE rci.reserva_id = r.id AND rci.combo_id = ri.combo_id
                   )
                 )
                 ORDER BY (ri.combo_id IS NOT NULL) DESC, ri.id ASC
               ) FILTER (WHERE ri.id IS NOT NULL), '[]'
             ) AS items
      FROM reservas r
      LEFT JOIN usuarios u1 ON u1.id = r.repartidor_entrega_id
      LEFT JOIN usuarios u2 ON u2.id = r.repartidor_retiro_id
      LEFT JOIN reserva_items ri ON ri.reserva_id = r.id
      LEFT JOIN muebles m ON m.id = ri.mueble_id
      LEFT JOIN combos c ON c.id = ri.combo_id
      ${whereClause}
      GROUP BY r.id, u1.nombre, u1.telefono, u2.nombre, u2.telefono
      ORDER BY r.fecha_inicio ASC, r.creado_en DESC
    `;

    const result = await db.query(query, params);
    res.json(result.rows);
  } catch (err) {
    console.error('[Despacho] Error en /entregas:', err);
    res.status(500).json({ error: err.message });
  }
});

/**
 * Obtener detalle de una reserva específica para despacho
 */
router.get('/reserva/:id', auth, async (req, res) => {
  try {
    const { id } = req.params;
    const result = await db.query(`
      SELECT r.*,
             u1.nombre AS repartidor_entrega_nombre,
             u2.nombre AS repartidor_retiro_nombre,
             COALESCE(
               (SELECT json_agg(h.* ORDER BY h.fecha_hora ASC)
                FROM reserva_despacho_historial h 
                WHERE h.reserva_id = r.id),
               '[]'::json
             ) AS historial_despacho
      FROM reservas r
      LEFT JOIN usuarios u1 ON u1.id = r.repartidor_entrega_id
      LEFT JOIN usuarios u2 ON u2.id = r.repartidor_retiro_id
      WHERE r.id = $1
    `, [id]);

    if (!result.rows.length) {
      return res.status(404).json({ error: 'Reserva no encontrada' });
    }

    const reserva = result.rows[0];

    // Obtener items desglosados
    const itemsRes = await db.query(`
      SELECT ri.*,
             COALESCE(ri.nombre, m.nombre, c.nombre) AS display_nombre,
             c.nombre AS combo_nombre,
             m.nombre AS mueble_nombre
      FROM reserva_items ri
      LEFT JOIN muebles m ON m.id = ri.mueble_id
      LEFT JOIN combos c ON c.id = ri.combo_id
      WHERE ri.reserva_id = $1
      ORDER BY (ri.combo_id IS NOT NULL) DESC, ri.id ASC
    `, [id]);

    const items = [];
    for (const it of itemsRes.rows) {
      let componentes = [];
      if (it.combo_id) {
        const compRes = await db.query(`
          SELECT rci.*, m.nombre AS mueble_nombre
          FROM reserva_combo_items rci
          JOIN muebles m ON m.id = rci.mueble_id
          WHERE rci.reserva_id = $1 AND rci.combo_id = $2
        `, [id, it.combo_id]);
        componentes = compRes.rows;
      }
      items.push({
        ...it,
        componentes
      });
    }

    reserva.items = items;
    res.json(reserva);
  } catch (err) {
    console.error('[Despacho] Error en /reserva/:id:', err);
    res.status(500).json({ error: err.message });
  }
});

/**
 * Registrar un paso en el proceso de despacho (Carga, Entrega o Retiro)
 * Exige validación de checklist: no permite confirmar si falta algún gancho
 */
router.post('/reserva/:id/paso', auth, async (req, res) => {
  const client = await db.connect();
  try {
    await client.query('BEGIN');
    const { id } = req.params;
    const { tipo_proceso, checklist, observaciones, faltantes } = req.body;

    if (!['carga', 'entrega', 'retiro'].includes(tipo_proceso)) {
      return res.status(400).json({ error: 'Tipo de proceso inválido. Debe ser: carga, entrega o retiro.' });
    }

    if (!Array.isArray(checklist) || checklist.length === 0) {
      return res.status(400).json({ error: 'El checklist no puede estar vacío.' });
    }

    // 1. Validar que la reserva existe
    const resRes = await client.query('SELECT * FROM reservas WHERE id = $1', [id]);
    if (!resRes.rows.length) {
      await client.query('ROLLBACK');
      return res.status(404).json({ error: 'Reserva no encontrada.' });
    }
    const reserva = resRes.rows[0];

    // 2. Validación de checklist según el proceso:
    // Para 'carga' y 'entrega', TODOS los elementos deben estar verificados (con gancho)
    const sinVerificar = checklist.filter(it => !it.verificado);
    if ((tipo_proceso === 'carga' || tipo_proceso === 'entrega') && sinVerificar.length > 0) {
      await client.query('ROLLBACK');
      const nombresFaltantes = sinVerificar.map(it => `${it.nombre} (${it.cantidad})`).join(', ');
      return res.status(400).json({
        error: `No puedes confirmar la ${tipo_proceso.toUpperCase()}: falta poner gancho a: ${nombresFaltantes}`,
        faltantes: sinVerificar
      });
    }

    // 3. Obtener nombre del usuario que realiza la acción
    const userRes = await client.query('SELECT nombre FROM usuarios WHERE id = $1', [req.user.id]);
    const usuarioNombre = userRes.rows.length ? userRes.rows[0].nombre : (req.user.nombre || 'Usuario');

    // 4. Determinar nuevo estado_despacho
    let nuevoEstadoDespacho = reserva.estado_despacho || 'pendiente';
    if (tipo_proceso === 'carga') {
      nuevoEstadoDespacho = 'cargado';
    } else if (tipo_proceso === 'entrega') {
      nuevoEstadoDespacho = 'entregado';
    } else if (tipo_proceso === 'retiro') {
      const tieneFaltantes = Array.isArray(faltantes) && faltantes.length > 0;
      nuevoEstadoDespacho = tieneFaltantes ? 'retirado_con_faltantes' : 'retirado';
    }

    // 5. Guardar en tabla de historial
    const insertQuery = `
      INSERT INTO reserva_despacho_historial 
        (reserva_id, tipo_proceso, usuario_id, usuario_nombre, checklist, observaciones, faltantes, fecha_hora)
      VALUES ($1, $2, $3, $4, $5, $6, $7, NOW())
      RETURNING *
    `;
    const histRes = await client.query(insertQuery, [
      id,
      tipo_proceso,
      req.user.id,
      usuarioNombre,
      JSON.stringify(checklist),
      observaciones || '',
      JSON.stringify(faltantes || [])
    ]);

    // 6. Actualizar estado de despacho en reservas
    await client.query(
      'UPDATE reservas SET estado_despacho = $1 WHERE id = $2',
      [nuevoEstadoDespacho, id]
    );

    await client.query('COMMIT');
    res.status(201).json({
      message: `Paso '${tipo_proceso}' confirmado y registrado exitosamente.`,
      historial: histRes.rows[0],
      estado_despacho: nuevoEstadoDespacho
    });
  } catch (err) {
    await client.query('ROLLBACK');
    console.error('[Despacho] Error al registrar paso:', err);
    res.status(500).json({ error: err.message });
  } finally {
    client.release();
  }
});

/**
 * Asignar repartidores a una reserva (Admin)
 * Permite asignar repartidor_entrega y repartidor_retiro de forma independiente
 */
router.put('/reserva/:id/asignar', admin, async (req, res) => {
  try {
    const { id } = req.params;
    const { repartidor_entrega_id, repartidor_retiro_id } = req.body;

    const query = `
      UPDATE reservas
      SET repartidor_entrega_id = $1,
          repartidor_retiro_id = $2
      WHERE id = $3
      RETURNING id, repartidor_entrega_id, repartidor_retiro_id, estado_despacho
    `;
    const result = await db.query(query, [
      repartidor_entrega_id || null,
      repartidor_retiro_id || null,
      id
    ]);

    if (!result.rows.length) {
      return res.status(404).json({ error: 'Reserva no encontrada.' });
    }

    res.json({
      message: 'Repartidores asignados correctamente.',
      reserva: result.rows[0]
    });
  } catch (err) {
    console.error('[Despacho] Error en asignar repartidores:', err);
    res.status(500).json({ error: err.message });
  }
});

/**
 * Listar usuarios con rol 'repartidor' o 'admin' para asignación
 */
router.get('/repartidores', auth, async (req, res) => {
  try {
    const result = await db.query(`
      SELECT id, nombre, email, telefono, rol, activo
      FROM usuarios
      WHERE rol IN ('repartidor', 'admin') AND activo = true
      ORDER BY nombre ASC
    `);
    res.json(result.rows);
  } catch (err) {
    console.error('[Despacho] Error en /repartidores:', err);
    res.status(500).json({ error: err.message });
  }
});

/**
 * Reporte de pérdidas / faltantes detectados en retiros (Admin)
 */
router.get('/reporte-perdidas', admin, async (req, res) => {
  try {
    const query = `
      SELECT h.id AS historial_id,
             h.fecha_hora,
             h.usuario_nombre AS retirado_por,
             h.observaciones,
             h.faltantes,
             r.id AS reserva_id,
             r.nombre_cliente,
             r.alias_cliente,
             r.telefono_cliente,
             r.fecha_inicio,
             r.fecha_fin,
             r.provincia,
             u_ent.nombre AS entregado_por
      FROM reserva_despacho_historial h
      JOIN reservas r ON r.id = h.reserva_id
      LEFT JOIN usuarios u_ent ON u_ent.id = r.repartidor_entrega_id
      WHERE h.tipo_proceso = 'retiro' 
        AND jsonb_array_length(h.faltantes) > 0
      ORDER BY h.fecha_hora DESC
    `;
    const result = await db.query(query);
    res.json(result.rows);
  } catch (err) {
    console.error('[Despacho] Error en /reporte-perdidas:', err);
    res.status(500).json({ error: err.message });
  }
});

module.exports = router;
