# Servidor MCP Remoto — Task Manager PWA

El Cloudflare Worker expone un servidor **Model Context Protocol (MCP)** remoto mediante transporte **Streamable HTTP** en `/mcp` (`https://<tu-worker>/mcp`).

## 1. Generar un token personal

1. Inicia sesión en Task Manager PWA.
2. Abre el menú de acciones → **Configuración** → **Acceso remoto (MCP)**.
3. Escribe un nombre para el token (por ejemplo, `Claude Desktop` o `Cursor`), elige si tiene acceso a todos los workspaces o solo a uno, y pulsa **Generar token**.
4. Copia el token generado (`tm_...`) o el snippet JSON de configuración. El token se guarda solo como hash SHA-256 en D1 y no vuelve a mostrarse; puedes revocarlo en cualquier momento desde el mismo panel.

## 2. Configurar tu cliente MCP

Ejemplo de configuración para clientes compatibles con MCP Streamable HTTP:

```json
{
  "mcpServers": {
    "taskmanager": {
      "url": "https://<tu-dominio>/mcp",
      "headers": {
        "Authorization": "Bearer tm_<tu-token>"
      }
    }
  }
}
```

## 3. Herramientas disponibles

| Herramienta | Descripción |
|---|---|
| `list_profiles` | Lista los workspaces accesibles y sus estados (incluyendo estados personalizados y terminales). |
| `list_tasks` | Lista y filtra tareas por estado, prioridad, categoría, texto, rango de fechas y completadas. |
| `get_task` | Obtiene el detalle completo de una tarea por `taskId` o `ticketNumber`. |
| `create_task` | Crea una nueva tarea (título, estado, prioridad, categoría, ticket, fechas, notas, subtareas, dependencias). |
| `update_task` | Actualiza parcialmente cualquier campo de una tarea existente sin perder el resto. |
| `move_task_status` | Mueve una tarea entre estados (por clave o etiqueta), actualiza `completedAt` y añade entrada opcional a `statusLog`. |
| `close_task` | Cierra una tarea moviéndola al estado terminal del workspace, fija `completedAt` y opcionalmente completa subtareas. |
| `manage_subtasks` | Añade, marca, desmarca, alterna, elimina o reemplaza subtareas de una tarea. |
| `delete_task` | Elimina permanentemente una tarea. |

## 4. Seguridad

- Autenticación mediante `Authorization: Bearer tm_...`.
- Los tokens se almacenan hasheados con SHA-256 en la tabla `mcp_tokens` de D1.
- Todos los campos sensibles de las tareas siguen cifrándose con AES-256-GCM mediante `DATA_ENCRYPTION_KEY`, igual que en la PWA.
- Aislamiento estricto por usuario (`user_id`) y soporte opcional de restricción por workspace (`profile_id`).
