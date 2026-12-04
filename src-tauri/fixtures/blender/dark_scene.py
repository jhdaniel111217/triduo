# Regression: a dusk scene rendered almost black passed review. Its brightness must be measured.
import math
import bpy

world = bpy.data.worlds.new("Night")
world.use_nodes = True
world.node_tree.nodes["Background"].inputs["Strength"].default_value = 0.0
bpy.context.scene.world = world
bpy.ops.mesh.primitive_plane_add(size=20)
bpy.ops.mesh.primitive_cube_add(size=2, location=(0, 0, 1))
bpy.ops.object.light_add(type='POINT', location=(0, -3, 2))
bpy.context.object.data.energy = 0.5
bpy.ops.object.camera_add(location=(0, -10, 3), rotation=(math.radians(80), 0, 0))
bpy.context.scene.camera = bpy.context.object
