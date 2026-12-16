import { PRIORITY, normalizeStatuses, isTerminalStatus } from '../../constants.js';
import { appendStatusLogEntry } from '../../statusLog.js';
import { resolveProfileId } from '../profiles.js';
import { scopedEntityId } from '../entityIds.js';
import { prepareTaskUpsert, readWorkspaceData } from '../repositories/entities.js';

const VALID_PRIORITIES = new Set(PRIORITY.map((p) => p.v));
const DATE_ONLY_REGEX = /^\d{4}-\d{2}-\d{2}$/;
const TIME_REGEX = /^\d{2}:\d{2}$/;
const MAX_LIST_LIMIT = 200;

export class ToolError extends Error {
  constructor(message) {
    super(message);
    this.name = 'ToolError';
  }
}

export const MCP_TOOLS = [
  {
    name: 'list_profiles',
    description: 'Lista los workspaces (perfiles) disponibles del usuario junto con sus estados configurados (incluyendo estados personalizados y cuáles son terminales).',
    inputSchema: {
      type: 'object',
      properties: {},
      additionalProperties: false,
    },
  },
  {
    name: 'list_tasks',
    description: 'Lista y filtra tareas de un workspace. Permite filtrar por estado, prioridad, categoría, búsqueda de texto, rango de fechas y si incluir completadas.',
    inputSchema: {
      type: 'object',
      properties: {
        profileId: { type: 'string', description: 'ID del workspace. Si se omite, usa el workspace por defecto (o el del token si está acotado).' },
        status: {
          oneOf: [
            { type: 'string' },
            { type: 'array', items: { type: 'string' } },
          ],
          description: 'Filtrar por clave o etiqueta de estado (o lista de estados).',
        },
        priority: { type: 'string', enum: ['low', 'medium', 'high', 'critical'], description: 'Filtrar por prioridad.' },
        category: { type: 'string', description: 'Filtrar por categoría (coincidencia insensible a mayúsculas).' },
        search: { type: 'string', description: 'Buscar texto en nombre, notas, número de ticket o categoría.' },
        includeCompleted: { type: 'boolean', description: 'Incluir tareas en estado terminal/completado (por defecto true).' },
        dueBefore: { type: 'string', description: 'Filtrar tareas con fecha <= YYYY-MM-DD.' },
        dueAfter: { type: 'string', description: 'Filtrar tareas con fecha >= YYYY-MM-DD.' },
        limit: { type: 'integer', minimum: 1, maximum: MAX_LIST_LIMIT, description: 'Máximo de tareas a devolver (por defecto 50, máx. 200).' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'get_task',
    description: 'Obtiene el detalle completo de una tarea por su taskId o por su ticketNumber.',
    inputSchema: {
      type: 'object',
      properties: {
        profileId: { type: 'string', description: 'ID del workspace (opcional).' },
        taskId: { type: 'string', description: 'ID de la tarea.' },
        ticketNumber: { type: 'string', description: 'Número de ticket (alternativa a taskId).' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'create_task',
    description: 'Crea una nueva tarea en el workspace indicado.',
    inputSchema: {
      type: 'object',
      properties: {
        profileId: { type: 'string', description: 'ID del workspace (opcional).' },
        name: { type: 'string', description: 'Título/nombre de la tarea (obligatorio).' },
        status: { type: 'string', description: 'Estado inicial (clave o etiqueta; por defecto not_done o el primer estado no terminal).' },
        priority: { type: 'string', enum: ['low', 'medium', 'high', 'critical'], description: 'Prioridad (por defecto medium).' },
        category: { type: 'string', description: 'Categoría o proyecto.' },
        ticketNumber: { type: 'string', description: 'Código o número de ticket (ej. PROJ-123).' },
        date: { type: 'string', description: 'Fecha objetivo/inicio en formato YYYY-MM-DD.' },
        endDate: { type: 'string', description: 'Fecha de fin en formato YYYY-MM-DD.' },
        time: { type: 'string', description: 'Hora en formato HH:MM.' },
        url: { type: 'string', description: 'URL relacionada con la tarea.' },
        notes: { type: 'string', description: 'Notas o descripción detallada.' },
        subtasks: {
          type: 'array',
          description: 'Lista de subtareas (texto o { text, done }).',
          items: {
            oneOf: [
              { type: 'string' },
              {
                type: 'object',
                properties: {
                  id: { type: 'string' },
                  text: { type: 'string' },
                  done: { type: 'boolean' },
                },
                required: ['text'],
              },
            ],
          },
        },
        dependencyTaskIds: {
          type: 'array',
          items: { type: 'string' },
          description: 'IDs de tareas de las que depende esta tarea.',
        },
        statusComment: { type: 'string', description: 'Comentario opcional inicial para el historial de estados (statusLog).' },
      },
      required: ['name'],
      additionalProperties: false,
    },
  },
  {
    name: 'update_task',
    description: 'Actualiza uno o más campos de una tarea existente sin perder los campos no enviados.',
    inputSchema: {
      type: 'object',
      properties: {
        profileId: { type: 'string', description: 'ID del workspace (opcional).' },
        taskId: { type: 'string', description: 'ID de la tarea a actualizar (obligatorio).' },
        name: { type: 'string', description: 'Nuevo título.' },
        status: { type: 'string', description: 'Nuevo estado (clave o etiqueta).' },
        statusComment: { type: 'string', description: 'Comentario opcional si cambia el estado.' },
        priority: { type: 'string', enum: ['low', 'medium', 'high', 'critical'], description: 'Nueva prioridad.' },
        category: { type: ['string', 'null'], description: 'Nueva categoría (o null/"" para limpiar).' },
        ticketNumber: { type: ['string', 'null'], description: 'Nuevo número de ticket.' },
        date: { type: ['string', 'null'], description: 'Nueva fecha YYYY-MM-DD (o null/"" para limpiar).' },
        endDate: { type: ['string', 'null'], description: 'Nueva fecha fin YYYY-MM-DD (o null/"" para limpiar).' },
        time: { type: ['string', 'null'], description: 'Nueva hora HH:MM (o null/"" para limpiar).' },
        url: { type: ['string', 'null'], description: 'Nueva URL.' },
        notes: { type: ['string', 'null'], description: 'Nuevas notas.' },
        hideInKanbanDone: { type: 'boolean', description: 'Ocultar en la columna Done de Kanban.' },
        subtasks: {
          type: 'array',
          description: 'Reemplaza la lista completa de subtareas.',
          items: {
            oneOf: [
              { type: 'string' },
              {
                type: 'object',
                properties: {
                  id: { type: 'string' },
                  text: { type: 'string' },
                  done: { type: 'boolean' },
                },
                required: ['text'],
              },
            ],
          },
        },
        dependencyTaskIds: {
          type: 'array',
          items: { type: 'string' },
          description: 'Lista de IDs de dependencias.',
        },
      },
      required: ['taskId'],
      additionalProperties: false,
    },
  },
  {
    name: 'move_task_status',
    description: 'Mueve una tarea a otro estado del workspace (por clave o etiqueta), gestiona automáticamente completedAt y registra un comentario opcional en statusLog.',
    inputSchema: {
      type: 'object',
      properties: {
        profileId: { type: 'string', description: 'ID del workspace (opcional).' },
        taskId: { type: 'string', description: 'ID de la tarea (obligatorio).' },
        status: { type: 'string', description: 'Estado destino (clave como "in_progress" o etiqueta como "En progreso").' },
        comment: { type: 'string', description: 'Comentario opcional para el historial de cambios de estado.' },
      },
      required: ['taskId', 'status'],
      additionalProperties: false,
    },
  },
  {
    name: 'close_task',
    description: 'Cierra/completa una tarea moviéndola al estado terminal del workspace, establece completedAt y opcionalmente completa sus subtareas y añade un comentario.',
    inputSchema: {
      type: 'object',
      properties: {
        profileId: { type: 'string', description: 'ID del workspace (opcional).' },
        taskId: { type: 'string', description: 'ID de la tarea a cerrar (obligatorio).' },
        status: { type: 'string', description: 'Estado terminal específico si el workspace tiene varios (por defecto done o el primer estado terminal).' },
        comment: { type: 'string', description: 'Comentario de cierre para statusLog.' },
        completeSubtasks: { type: 'boolean', description: 'Si es true, marca todas las subtareas como completadas.' },
      },
      required: ['taskId'],
      additionalProperties: false,
    },
  },
  {
    name: 'manage_subtasks',
    description: 'Gestiona subtareas de una tarea existente: añadir, marcar/desmarcar, alternar, eliminar o reemplazar.',
    inputSchema: {
      type: 'object',
      properties: {
        profileId: { type: 'string', description: 'ID del workspace (opcional).' },
        taskId: { type: 'string', description: 'ID de la tarea (obligatorio).' },
        action: {
          type: 'string',
          enum: ['add', 'toggle', 'complete', 'uncomplete', 'remove', 'replace'],
          description: 'Acción a realizar sobre las subtareas.',
        },
        text: { type: 'string', description: 'Texto de la subtarea (para action="add", o para localizar si no se envía subtaskId).' },
        subtaskId: { type: 'string', description: 'ID de la subtarea (para toggle/complete/uncomplete/remove).' },
        subtasks: {
          type: 'array',
          description: 'Nueva lista completa (para action="replace").',
          items: {
            oneOf: [
              { type: 'string' },
              {
                type: 'object',
                properties: {
                  id: { type: 'string' },
                  text: { type: 'string' },
                  done: { type: 'boolean' },
                },
                required: ['text'],
              },
            ],
          },
        },
      },
      required: ['taskId', 'action'],
      additionalProperties: false,
    },
  },
  {
    name: 'delete_task',
    description: 'Elimina permanentemente una tarea del workspace.',
    inputSchema: {
      type: 'object',
      properties: {
        profileId: { type: 'string', description: 'ID del workspace (opcional).' },
        taskId: { type: 'string', description: 'ID de la tarea a eliminar (obligatorio).' },
      },
      required: ['taskId'],
      additionalProperties: false,
    },
  },
];

function validateOptionalDate(value, fieldName) {
  if (value === undefined) return undefined;
  if (value === null || value === '') return '';
  if (typeof value !== 'string' || !DATE_ONLY_REGEX.test(value.trim())) {
    throw new ToolError(`El campo "${fieldName}" debe tener formato YYYY-MM-DD.`);
  }
  return value.trim();
}

function validateOptionalTime(value) {
  if (value === undefined) return undefined;
  if (value === null || value === '') return '';
  if (typeof value !== 'string' || !TIME_REGEX.test(value.trim())) {
    throw new ToolError('El campo "time" debe tener formato HH:MM.');
  }
  return value.trim();
}

function normalizeInputSubtasks(rawSubtasks) {
  if (!Array.isArray(rawSubtasks)) {
    throw new ToolError('El campo "subtasks" debe ser un array.');
  }
  const out = [];
  for (const item of rawSubtasks) {
    if (typeof item === 'string') {
      const text = item.trim();
      if (text) out.push({ id: `st-${crypto.randomUUID()}`, text, done: false });
    } else if (item && typeof item === 'object') {
      const text = typeof item.text === 'string' ? item.text.trim() : '';
      if (!text) continue;
      const id = typeof item.id === 'string' && item.id.trim() ? item.id.trim() : `st-${crypto.randomUUID()}`;
      out.push({ id, text, done: Boolean(item.done) });
    }
  }
  return out;
}

function resolveStatusValue(input, statuses) {
  if (typeof input !== 'string' || !input.trim()) return null;
  const needle = input.trim().toLowerCase();
  const byKey = statuses.find((s) => s.v.toLowerCase() === needle);
  if (byKey) return byKey.v;
  const byLabel = statuses.find((s) => (s.label || '').trim().toLowerCase() === needle);
  if (byLabel) return byLabel.v;
  return null;
}

function formatAvailableStatuses(statuses) {
  return statuses.map((s) => `${s.v} (${s.label})`).join(', ');
}

function applyStatusTransition(task, nextStatus, statuses, comment) {
  const prevStatus = task.status;
  const wasTerminal = isTerminalStatus(prevStatus, statuses);
  const nowTerminal = isTerminalStatus(nextStatus, statuses);

  let completedAt = task.completedAt || '';
  if (nowTerminal && !wasTerminal) {
    completedAt = new Date().toISOString();
  } else if (nowTerminal && !completedAt) {
    completedAt = new Date().toISOString();
  } else if (!nowTerminal && wasTerminal) {
    completedAt = '';
  }

  let updated = {
    ...task,
    status: nextStatus,
    completedAt,
  };

  if (typeof comment === 'string' && comment.trim()) {
    updated = appendStatusLogEntry(updated, {
      fromStatus: prevStatus || null,
      toStatus: nextStatus,
      comment: comment.trim(),
    });
  }

  return updated;
}

async function resolveTargetWorkspace(ctx, requestedProfileId) {
  const { env, userId, scopedProfileId, dataKey } = ctx;
  const reqId = typeof requestedProfileId === 'string' && requestedProfileId.trim()
    ? requestedProfileId.trim()
    : null;

  if (scopedProfileId && reqId && reqId !== scopedProfileId) {
    throw new ToolError(`Este token solo tiene acceso al workspace "${scopedProfileId}".`);
  }

  const targetId = scopedProfileId || reqId;
  let profileId;
  if (targetId) {
    const row = await env.DB.prepare(
      'SELECT id FROM profiles WHERE id = ? AND user_id = ?'
    ).bind(targetId, userId).first();
    if (!row?.id) {
      throw new ToolError(`Workspace no encontrado: "${targetId}".`);
    }
    profileId = row.id;
  } else {
    profileId = await resolveProfileId(env, userId, null, dataKey);
  }

  const data = await readWorkspaceData(env, dataKey, userId, profileId);
  const profile = data.profiles.find((p) => p.id === profileId) || null;
  const statuses = normalizeStatuses(profile?.customStatuses);

  return {
    profileId,
    profile,
    profiles: data.profiles,
    statuses,
    tasks: data.tasks,
  };
}

function findTaskOrThrow(tasks, taskId) {
  if (typeof taskId !== 'string' || !taskId.trim()) {
    throw new ToolError('El campo "taskId" es obligatorio.');
  }
  const found = tasks.find((t) => t.id === taskId.trim());
  if (!found) {
    throw new ToolError(`Tarea no encontrada: "${taskId}".`);
  }
  return found;
}

async function persistTask(ctx, profileId, task) {
  const stmt = await prepareTaskUpsert(ctx.env, ctx.dataKey, profileId, ctx.userId, task, ctx.taskSchema);
  await stmt.run();
}

export async function executeMcpTool(toolName, rawArgs, ctx) {
  const args = rawArgs && typeof rawArgs === 'object' && !Array.isArray(rawArgs) ? rawArgs : {};

  switch (toolName) {
    case 'list_profiles': {
      const defaultProfileId = await resolveProfileId(ctx.env, ctx.userId, null, ctx.dataKey);
      const data = await readWorkspaceData(ctx.env, ctx.dataKey, ctx.userId, ctx.scopedProfileId || defaultProfileId);
      const visibleProfiles = ctx.scopedProfileId
        ? data.profiles.filter((p) => p.id === ctx.scopedProfileId)
        : data.profiles;

      return {
        defaultProfileId: ctx.scopedProfileId || defaultProfileId,
        scopedToSingleProfile: Boolean(ctx.scopedProfileId),
        profiles: visibleProfiles.map((p) => ({
          id: p.id,
          name: p.name,
          isDefault: p.id === (ctx.scopedProfileId || defaultProfileId),
          statuses: normalizeStatuses(p.customStatuses).map((s) => ({
            v: s.v,
            label: s.label,
            kind: s.kind,
            isTerminal: s.isTerminal,
            canBeFocused: s.canBeFocused,
          })),
        })),
      };
    }

    case 'list_tasks': {
      const ws = await resolveTargetWorkspace(ctx, args.profileId);
      let items = ws.tasks;

      if (args.includeCompleted === false) {
        items = items.filter((t) => !isTerminalStatus(t.status, ws.statuses));
      }

      if (args.status !== undefined) {
        const rawStatuses = Array.isArray(args.status) ? args.status : [args.status];
        const resolvedSet = new Set();
        for (const s of rawStatuses) {
          const resolved = resolveStatusValue(s, ws.statuses);
          if (!resolved) {
            throw new ToolError(`Estado inválido: "${s}". Disponibles: ${formatAvailableStatuses(ws.statuses)}`);
          }
          resolvedSet.add(resolved);
        }
        items = items.filter((t) => resolvedSet.has(t.status));
      }

      if (args.priority !== undefined) {
        if (!VALID_PRIORITIES.has(args.priority)) {
          throw new ToolError('Prioridad inválida. Valores permitidos: low, medium, high, critical.');
        }
        items = items.filter((t) => t.priority === args.priority);
      }

      if (typeof args.category === 'string' && args.category.trim()) {
        const catNeedle = args.category.trim().toLowerCase();
        items = items.filter((t) => (t.category || '').trim().toLowerCase() === catNeedle);
      }

      if (typeof args.search === 'string' && args.search.trim()) {
        const q = args.search.trim().toLowerCase();
        items = items.filter((t) =>
          (t.name || '').toLowerCase().includes(q)
          || (t.notes || '').toLowerCase().includes(q)
          || (t.ticketNumber || '').toLowerCase().includes(q)
          || (t.category || '').toLowerCase().includes(q)
        );
      }

      const dueBefore = validateOptionalDate(args.dueBefore, 'dueBefore');
      if (dueBefore) {
        items = items.filter((t) => t.date && t.date <= dueBefore);
      }

      const dueAfter = validateOptionalDate(args.dueAfter, 'dueAfter');
      if (dueAfter) {
        items = items.filter((t) => t.date && t.date >= dueAfter);
      }

      const limit = Number.isInteger(args.limit) && args.limit > 0
        ? Math.min(args.limit, MAX_LIST_LIMIT)
        : 50;

      const total = items.length;
      const sliced = items.slice(0, limit);

      return {
        profileId: ws.profileId,
        profileName: ws.profile?.name || '',
        total,
        returned: sliced.length,
        tasks: sliced,
      };
    }

    case 'get_task': {
      const ws = await resolveTargetWorkspace(ctx, args.profileId);
      const taskId = typeof args.taskId === 'string' ? args.taskId.trim() : '';
      const ticketNumber = typeof args.ticketNumber === 'string' ? args.ticketNumber.trim() : '';

      if (!taskId && !ticketNumber) {
        throw new ToolError('Debes proporcionar "taskId" o "ticketNumber".');
      }

      const task = taskId
        ? ws.tasks.find((t) => t.id === taskId)
        : ws.tasks.find((t) => (t.ticketNumber || '').trim().toLowerCase() === ticketNumber.toLowerCase());

      if (!task) {
        throw new ToolError(taskId ? `Tarea no encontrada: "${taskId}".` : `Tarea con ticket "${ticketNumber}" no encontrada.`);
      }

      return {
        profileId: ws.profileId,
        task,
        availableStatuses: ws.statuses.map((s) => ({ v: s.v, label: s.label, isTerminal: s.isTerminal })),
      };
    }

    case 'create_task': {
      const ws = await resolveTargetWorkspace(ctx, args.profileId);
      const name = typeof args.name === 'string' ? args.name.trim() : '';
      if (!name) {
        throw new ToolError('El campo "name" es obligatorio y no puede estar vacío.');
      }

      let status;
      if (args.status !== undefined && args.status !== '') {
        status = resolveStatusValue(args.status, ws.statuses);
        if (!status) {
          throw new ToolError(`Estado inválido: "${args.status}". Disponibles: ${formatAvailableStatuses(ws.statuses)}`);
        }
      } else {
        const defaultStatus = ws.statuses.find((s) => s.v === 'not_done')
          || ws.statuses.find((s) => !s.isTerminal)
          || ws.statuses[0];
        status = defaultStatus.v;
      }

      const priority = args.priority === undefined ? 'medium' : args.priority;
      if (!VALID_PRIORITIES.has(priority)) {
        throw new ToolError('Prioridad inválida. Valores permitidos: low, medium, high, critical.');
      }

      const date = validateOptionalDate(args.date, 'date') || null;
      const endDate = validateOptionalDate(args.endDate, 'endDate') || '';
      const time = validateOptionalTime(args.time) || null;
      const subtasks = args.subtasks !== undefined ? normalizeInputSubtasks(args.subtasks) : [];
      const dependencyTaskIds = Array.isArray(args.dependencyTaskIds)
        ? [...new Set(args.dependencyTaskIds.filter((x) => typeof x === 'string' && x.trim()).map((x) => x.trim()))]
        : [];

      const nowIso = new Date().toISOString();
      let task = {
        id: crypto.randomUUID(),
        name,
        status,
        priority,
        category: typeof args.category === 'string' && args.category.trim() ? args.category.trim() : null,
        ticketNumber: typeof args.ticketNumber === 'string' ? args.ticketNumber.trim() : '',
        date,
        endDate,
        time,
        url: typeof args.url === 'string' ? args.url.trim() : '',
        notes: typeof args.notes === 'string' ? args.notes : '',
        subtasks,
        dependencyTaskIds,
        plannedSlots: [],
        hideInKanbanDone: false,
        completedAt: isTerminalStatus(status, ws.statuses) ? nowIso : '',
        statusLog: [],
      };

      if (typeof args.statusComment === 'string' && args.statusComment.trim()) {
        task = appendStatusLogEntry(task, {
          fromStatus: null,
          toStatus: status,
          comment: args.statusComment.trim(),
          at: nowIso,
        });
      }

      await persistTask(ctx, ws.profileId, task);

      return {
        profileId: ws.profileId,
        task,
      };
    }

    case 'update_task': {
      const ws = await resolveTargetWorkspace(ctx, args.profileId);
      const existing = findTaskOrThrow(ws.tasks, args.taskId);
      let updated = { ...existing };

      if (args.name !== undefined) {
        const nextName = typeof args.name === 'string' ? args.name.trim() : '';
        if (!nextName) throw new ToolError('El campo "name" no puede quedar vacío.');
        updated.name = nextName;
      }
      if (args.priority !== undefined) {
        if (!VALID_PRIORITIES.has(args.priority)) {
          throw new ToolError('Prioridad inválida. Valores permitidos: low, medium, high, critical.');
        }
        updated.priority = args.priority;
      }
      if (args.category !== undefined) {
        updated.category = typeof args.category === 'string' && args.category.trim() ? args.category.trim() : null;
      }
      if (args.ticketNumber !== undefined) {
        updated.ticketNumber = typeof args.ticketNumber === 'string' ? args.ticketNumber.trim() : '';
      }
      if (args.date !== undefined) {
        updated.date = validateOptionalDate(args.date, 'date') || null;
      }
      if (args.endDate !== undefined) {
        updated.endDate = validateOptionalDate(args.endDate, 'endDate') || '';
      }
      if (args.time !== undefined) {
        updated.time = validateOptionalTime(args.time) || null;
      }
      if (args.url !== undefined) {
        updated.url = typeof args.url === 'string' ? args.url.trim() : '';
      }
      if (args.notes !== undefined) {
        updated.notes = typeof args.notes === 'string' ? args.notes : '';
      }
      if (args.hideInKanbanDone !== undefined) {
        updated.hideInKanbanDone = Boolean(args.hideInKanbanDone);
      }
      if (args.subtasks !== undefined) {
        updated.subtasks = normalizeInputSubtasks(args.subtasks);
      }
      if (args.dependencyTaskIds !== undefined) {
        if (!Array.isArray(args.dependencyTaskIds)) {
          throw new ToolError('El campo "dependencyTaskIds" debe ser un array de strings.');
        }
        updated.dependencyTaskIds = [
          ...new Set(args.dependencyTaskIds.filter((x) => typeof x === 'string' && x.trim()).map((x) => x.trim())),
        ];
      }
      if (args.status !== undefined) {
        const nextStatus = resolveStatusValue(args.status, ws.statuses);
        if (!nextStatus) {
          throw new ToolError(`Estado inválido: "${args.status}". Disponibles: ${formatAvailableStatuses(ws.statuses)}`);
        }
        updated = applyStatusTransition(updated, nextStatus, ws.statuses, args.statusComment);
      }

      await persistTask(ctx, ws.profileId, updated);

      return {
        profileId: ws.profileId,
        task: updated,
      };
    }

    case 'move_task_status': {
      const ws = await resolveTargetWorkspace(ctx, args.profileId);
      const existing = findTaskOrThrow(ws.tasks, args.taskId);
      const nextStatus = resolveStatusValue(args.status, ws.statuses);
      if (!nextStatus) {
        throw new ToolError(`Estado inválido: "${args.status}". Disponibles: ${formatAvailableStatuses(ws.statuses)}`);
      }
      const previousStatus = existing.status;
      const updated = applyStatusTransition(existing, nextStatus, ws.statuses, args.comment);
      await persistTask(ctx, ws.profileId, updated);

      return {
        profileId: ws.profileId,
        previousStatus,
        task: updated,
      };
    }

    case 'close_task': {
      const ws = await resolveTargetWorkspace(ctx, args.profileId);
      const existing = findTaskOrThrow(ws.tasks, args.taskId);

      let terminalStatus;
      if (args.status !== undefined && args.status !== '') {
        const resolved = resolveStatusValue(args.status, ws.statuses);
        if (!resolved || !isTerminalStatus(resolved, ws.statuses)) {
          const terminals = ws.statuses.filter((s) => s.isTerminal);
          throw new ToolError(
            `El estado "${args.status}" no es un estado terminal. Estados terminales disponibles: ${formatAvailableStatuses(terminals)}`
          );
        }
        terminalStatus = resolved;
      } else {
        const doneDef = ws.statuses.find((s) => s.v === 'done' && s.isTerminal)
          || ws.statuses.find((s) => s.isTerminal);
        terminalStatus = doneDef ? doneDef.v : 'done';
      }

      const previousStatus = existing.status;
      let updated = applyStatusTransition(existing, terminalStatus, ws.statuses, args.comment);

      if (args.completeSubtasks === true && Array.isArray(updated.subtasks) && updated.subtasks.length > 0) {
        updated = {
          ...updated,
          subtasks: updated.subtasks.map((st) => ({ ...st, done: true })),
        };
      }

      await persistTask(ctx, ws.profileId, updated);

      return {
        profileId: ws.profileId,
        previousStatus,
        task: updated,
      };
    }

    case 'manage_subtasks': {
      const ws = await resolveTargetWorkspace(ctx, args.profileId);
      const existing = findTaskOrThrow(ws.tasks, args.taskId);
      const current = Array.isArray(existing.subtasks) ? [...existing.subtasks] : [];
      const action = args.action;

      const findSubtaskIndex = () => {
        if (typeof args.subtaskId === 'string' && args.subtaskId.trim()) {
          return current.findIndex((st) => st.id === args.subtaskId.trim());
        }
        if (typeof args.text === 'string' && args.text.trim()) {
          const needle = args.text.trim().toLowerCase();
          return current.findIndex((st) => (st.text || '').trim().toLowerCase() === needle);
        }
        return -1;
      };

      let nextSubtasks = current;

      if (action === 'add') {
        const text = typeof args.text === 'string' ? args.text.trim() : '';
        if (!text) throw new ToolError('El campo "text" es obligatorio para action="add".');
        nextSubtasks = [...current, { id: `st-${crypto.randomUUID()}`, text, done: false }];
      } else if (action === 'replace') {
        nextSubtasks = normalizeInputSubtasks(args.subtasks);
      } else if (['toggle', 'complete', 'uncomplete', 'remove'].includes(action)) {
        const idx = findSubtaskIndex();
        if (idx === -1) {
          throw new ToolError('Subtarea no encontrada. Especifica un "subtaskId" o "text" válido.');
        }
        if (action === 'remove') {
          nextSubtasks = current.filter((_, i) => i !== idx);
        } else {
          const target = current[idx];
          const nextDone = action === 'toggle' ? !target.done : action === 'complete';
          nextSubtasks = current.map((st, i) => (i === idx ? { ...st, done: nextDone } : st));
        }
      } else {
        throw new ToolError(`Acción de subtareas inválida: "${action}".`);
      }

      const updated = { ...existing, subtasks: nextSubtasks };
      await persistTask(ctx, ws.profileId, updated);

      return {
        profileId: ws.profileId,
        task: updated,
      };
    }

    case 'delete_task': {
      const ws = await resolveTargetWorkspace(ctx, args.profileId);
      const existing = findTaskOrThrow(ws.tasks, args.taskId);

      await ctx.env.DB.prepare(
        'DELETE FROM tasks WHERE user_id = ? AND profile_id = ? AND id = ?'
      ).bind(ctx.userId, ws.profileId, scopedEntityId(ws.profileId, existing.id)).run();

      return {
        deleted: true,
        profileId: ws.profileId,
        taskId: existing.id,
        name: existing.name,
      };
    }

    default:
      throw new ToolError(`Herramienta desconocida: "${toolName}".`);
  }
}
