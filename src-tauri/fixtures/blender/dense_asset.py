# Regression: an asset over its triangle limit must be reduced, then centered on the floor.
import bpy

bpy.ops.mesh.primitive_uv_sphere_add(segments=128, ring_count=64, radius=1, location=(3, -2, 5))
sphere = bpy.context.object
sphere.modifiers.new("Smooth", 'SUBSURF').levels = 1
