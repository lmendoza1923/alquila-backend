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

    // Fecha de consulta (permite a repartidores y administradores revisar cualquier fecha seleccionada)
    const todayStr = new Date().toLocaleDateString('en-CA');
    const fechaEfectiva = fecha || todayStr;

    let whereConditions = ["r.estado != 'cancelada'"];
    let params = [];

    // Agregamos fechaEfectiva como parámetro 1 siempre
    params.push(fechaEfectiva);
    const fIdx = params.length; // $1

    // Filtro por repartidor y regla de retiro al día siguiente
    if (!esAdmin) {
      params.push(userId);
      const uIdx = params.length; // $2

      // El repartidor solo ve lo que le corresponde HOY:
      // Entrega si hoy es la fecha_inicio, o retiro si hoy es fecha_fin + 1 día (o pendientes)
      whereConditions.push(`(
        (r.repartidor_entrega_id = $${uIdx} AND r.fecha_inicio = $${fIdx}::date)
        OR
        (r.repartidor_retiro_id = $${uIdx} AND (COALESCE(r.fecha_fin, r.fecha_inicio) + INTERVAL '1 day')::date = $${fIdx}::date)
        OR
        (r.repartidor_entrega_id = $${uIdx} AND r.estado_despacho IN ('pendiente', 'cargado') AND r.fecha_inicio <= $${fIdx}::date)
        OR
        (r.repartidor_retiro_id = $${uIdx} AND r.estado_despacho = 'entregado' AND (COALESCE(r.fecha_fin, r.fecha_inicio) + INTERVAL '1 day')::date <= $${fIdx}::date)
      )`);
    } else {
      if (repartidor_id && repartidor_id !== 'todos') {
        params.push(repartidor_id);
        const rIdx = params.length;
        whereConditions.push(`(r.repartidor_entrega_id = $${rIdx} OR r.repartidor_retiro_id = $${rIdx})`);
      }

      if (filtro === 'entrega') {
        whereConditions.push(`r.fecha_inicio = $${fIdx}::date`);
      } else if (filtro === 'retiro') {
        whereConditions.push(`(COALESCE(r.fecha_fin, r.fecha_inicio) + INTERVAL '1 day')::date = $${fIdx}::date`);
      } else {
        whereConditions.push(`(
          r.fecha_inicio = $${fIdx}::date 
          OR (COALESCE(r.fecha_fin, r.fecha_inicio) + INTERVAL '1 day')::date = $${fIdx}::date
          OR ($${fIdx}::date >= r.fecha_inicio AND $${fIdx}::date <= (COALESCE(r.fecha_fin, r.fecha_inicio) + INTERVAL '1 day')::date)
        )`);
      }
    }

    const whereClause = whereConditions.length ? 'WHERE ' + whereConditions.join(' AND ') : '';

    const query = `
      SELECT r.*,
             TO_CHAR((COALESCE(r.fecha_fin, r.fecha_inicio) + INTERVAL '1 day')::date, 'YYYY-MM-DD') AS fecha_retiro_programada,
             CASE 
               WHEN (COALESCE(r.fecha_fin, r.fecha_inicio) + INTERVAL '1 day')::date = $${fIdx}::date THEN 'retiro'
               WHEN r.fecha_inicio = $${fIdx}::date THEN 'entrega'
               ELSE 'activo'
             END AS tarea_del_dia,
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
                       ) ORDER BY m2.nombre ASC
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
      ORDER BY r.fecha_inicio ASC, (r.hora_entrega IS NULL), r.hora_entrega ASC, r.creado_en DESC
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
          ORDER BY m.nombre ASC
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
    const { tipo_proceso, checklist, observaciones, faltantes, firma_digital } = req.body;

    if (!['carga', 'entrega', 'retiro'].includes(tipo_proceso)) {
      await client.query('ROLLBACK');
      return res.status(400).json({ error: 'Tipo de proceso inválido. Debe ser: carga, entrega o retiro.' });
    }

    if (!Array.isArray(checklist) || checklist.length === 0) {
      await client.query('ROLLBACK');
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

    // 2.1 Validación obligatoria de firma digital para ENTREGA
    const firmaLimpia = typeof firma_digital === 'string' ? firma_digital.trim() : '';
    if (tipo_proceso === 'entrega') {
      if (!firmaLimpia || !firmaLimpia.startsWith('data:image/') || firmaLimpia.length < 100) {
        await client.query('ROLLBACK');
        return res.status(400).json({
          error: 'La firma digital de quien recibe es obligatoria para confirmar la entrega.'
        });
      }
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
        (reserva_id, tipo_proceso, usuario_id, usuario_nombre, checklist, observaciones, faltantes, firma_digital, fecha_hora)
      VALUES ($1, $2, $3, $4, $5, $6, $7, $8, NOW())
      RETURNING *
    `;
    const histRes = await client.query(insertQuery, [
      id,
      tipo_proceso,
      req.user.id,
      usuarioNombre,
      JSON.stringify(checklist),
      observaciones || '',
      JSON.stringify(faltantes || []),
      tipo_proceso === 'entrega' ? firmaLimpia : null
    ]);

    // 6. Actualizar estado de despacho (y firma de entrega si aplica) en reservas
    if (tipo_proceso === 'entrega') {
      await client.query(
        'UPDATE reservas SET estado_despacho = $1, firma_entrega = $2, firma_entrega_en = NOW() WHERE id = $3',
        [nuevoEstadoDespacho, firmaLimpia, id]
      );
    } else {
      await client.query(
        'UPDATE reservas SET estado_despacho = $1 WHERE id = $2',
        [nuevoEstadoDespacho, id]
      );
    }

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
 * Asignar repartidores y hora de entrega/retiro a una reserva (Admin)
 * Permite asignar repartidor_entrega, repartidor_retiro y horas de forma flexible
 */
router.put('/reserva/:id/asignar', admin, async (req, res) => {
  try {
    const { id } = req.params;
    const { repartidor_entrega_id, repartidor_retiro_id, hora_entrega, hora_retiro } = req.body;

    const fields = [];
    const values = [];
    let idx = 1;

    if (repartidor_entrega_id !== undefined) {
      fields.push(`repartidor_entrega_id = $${idx++}`);
      values.push(repartidor_entrega_id || null);
    }
    if (repartidor_retiro_id !== undefined) {
      fields.push(`repartidor_retiro_id = $${idx++}`);
      values.push(repartidor_retiro_id || null);
    }
    if (hora_entrega !== undefined) {
      fields.push(`hora_entrega = $${idx++}`);
      values.push(hora_entrega ? hora_entrega.trim() : null);
    }
    if (hora_retiro !== undefined) {
      fields.push(`hora_retiro = $${idx++}`);
      values.push(hora_retiro ? hora_retiro.trim() : null);
    }

    if (fields.length === 0) {
      return res.status(400).json({ error: 'No se enviaron campos para actualizar.' });
    }

    values.push(id);
    const query = `
      UPDATE reservas
      SET ${fields.join(', ')}
      WHERE id = $${idx}
      RETURNING id, repartidor_entrega_id, repartidor_retiro_id, hora_entrega, hora_retiro, estado_despacho
    `;
    const result = await db.query(query, values);

    if (!result.rows.length) {
      return res.status(404).json({ error: 'Reserva no encontrada.' });
    }

    res.json({
      message: 'Datos de despacho asignados correctamente.',
      reserva: result.rows[0]
    });
  } catch (err) {
    console.error('[Despacho] Error en asignar repartidores/hora:', err);
    res.status(500).json({ error: err.message });
  }
});

/**
 * Listar usuarios con rol 'repartidor' o 'admin' para asignación
 */
router.get('/repartidores', auth, async (req, res) => {
  try {
    const result = await db.query(`
      SELECT id, nombre, usuario, email, telefono, rol, activo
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
 * Conteo de alertas de faltantes no resueltos para el punto rojo en Navbar (Admin)
 */
router.get('/alertas-count', auth, async (req, res) => {
  try {
    const query = `
      SELECT COUNT(DISTINCT h.reserva_id) AS total_alertas
      FROM reserva_despacho_historial h
      WHERE jsonb_array_length(h.faltantes) > 0
        AND COALESCE(h.resuelto, false) = false
    `;
    const result = await db.query(query);
    const total = parseInt(result.rows[0]?.total_alertas || 0, 10);
    res.json({ total_alertas: total });
  } catch (err) {
    console.error('[Despacho] Error en /alertas-count:', err);
    res.status(500).json({ error: err.message });
  }
});

/**
 * Reporte de pérdidas / faltantes detectados en Carga, Entrega o Retiro (Admin)
 */
router.get('/reporte-perdidas', admin, async (req, res) => {
  try {
    const query = `
      SELECT h.id AS historial_id,
             h.fecha_hora,
             h.tipo_proceso,
             h.usuario_nombre,
             h.observaciones,
             h.faltantes,
             COALESCE(h.resuelto, false) AS resuelto,
             h.resuelto_en,
             h.resuelto_por,
             r.id AS reserva_id,
             r.nombre_cliente,
             r.alias_cliente,
             r.telefono_cliente,
             r.fecha_inicio,
             r.fecha_fin,
             r.provincia,
             r.hora_entrega,
             u_ent.nombre AS entregado_por,
             u_ret.nombre AS retirado_por
      FROM reserva_despacho_historial h
      JOIN reservas r ON r.id = h.reserva_id
      LEFT JOIN usuarios u_ent ON u_ent.id = r.repartidor_entrega_id
      LEFT JOIN usuarios u_ret ON u_ret.id = r.repartidor_retiro_id
      WHERE jsonb_array_length(h.faltantes) > 0
      ORDER BY COALESCE(h.resuelto, false) ASC, h.fecha_hora DESC
    `;
    const result = await db.query(query);
    res.json(result.rows);
  } catch (err) {
    console.error('[Despacho] Error en /reporte-perdidas:', err);
    res.status(500).json({ error: err.message });
  }
});

/**
 * Marcar una alerta de faltante específica como resuelta / descartada (Admin)
 */
router.put('/historial/:id/resolver', admin, async (req, res) => {
  try {
    const { id } = req.params;
    const { resuelto = true } = req.body;
    const usuarioNombre = req.user?.nombre || 'Administrador';

    const result = await db.query(`
      UPDATE reserva_despacho_historial
      SET resuelto = $1,
          resuelto_en = CASE WHEN $1 = true THEN NOW() ELSE NULL END,
          resuelto_por = CASE WHEN $1 = true THEN $2 ELSE NULL END
      WHERE id = $3
      RETURNING *
    `, [resuelto, usuarioNombre, id]);

    if (!result.rows.length) {
      return res.status(404).json({ error: 'Registro de historial no encontrado.' });
    }

    res.json({ message: 'Alerta actualizada correctamente.', historial: result.rows[0] });
  } catch (err) {
    console.error('[Despacho] Error en /historial/:id/resolver:', err);
    res.status(500).json({ error: err.message });
  }
});

/**
 * Limpiar / restablecer todas las alertas de faltantes pendientes (Admin)
 */
router.post('/alertas/limpiar-todas', admin, async (req, res) => {
  try {
    const usuarioNombre = req.user?.nombre || 'Administrador';
    const result = await db.query(`
      UPDATE reserva_despacho_historial
      SET resuelto = true,
          resuelto_en = NOW(),
          resuelto_por = $1
      WHERE jsonb_array_length(faltantes) > 0
        AND COALESCE(resuelto, false) = false
      RETURNING id
    `, [usuarioNombre]);

    res.json({ message: 'Todas las alertas de faltantes han sido marcadas como resueltas.', actualizadas: result.rowCount });
  } catch (err) {
    console.error('[Despacho] Error en /alertas/limpiar-todas:', err);
    res.status(500).json({ error: err.message });
  }
});

module.exports = router;
