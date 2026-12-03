"""将已批准预览中的改动转换成一批内部编辑命令。"""

from server.kernel.objects.object_edits import (
    CreateObject,
    DeleteObject,
    ObjectCommand,
    ObjectIdentity,
    PropertyPatch,
)

from .action_inputs import Doc
from .action_relation_rules import RELATION_RULES, relation_command


def action_commands(objects: list[Doc], changes: list[Doc]) -> list[ObjectCommand]:
    versions = {(o["objectType"], o["primaryKey"]): o["objectVersion"] for o in objects}
    commands: list[ObjectCommand] = []
    updates: dict[ObjectIdentity, Doc] = {}
    for change in changes:
        kind = change.get("kind")
        if kind in RELATION_RULES:
            commands.append(relation_command(change))
            continue
        name, key = change["objectType"], change["primaryKey"]
        target = {"objectType": name, "primaryKey": key, "expectedVersion": versions[name, key]}
        if kind == "createObject":
            commands.append(CreateObject(**target, properties=change["set"]))
        elif kind == "deleteObject":
            commands.append(DeleteObject(**target))
        else:
            updates.setdefault((name, key), {})[change["property"]] = change["after"]
    commands.extend(
        PropertyPatch(objectType=t, primaryKey=k, expectedVersion=versions[t, k], properties=props)
        for (t, k), props in updates.items()
    )
    return commands
